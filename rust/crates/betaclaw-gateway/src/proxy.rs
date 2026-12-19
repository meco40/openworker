//! Router and reverse proxy.
//!
//! The gateway owns the public listener. Requests are handled in this order:
//!
//! 1. `GET /__rust/health` — infrastructure healthcheck only, never part of the
//!    `/api` contract.
//! 2. `/ws` — the WebSocket upgrade, handled natively.
//! 3. Migrated API routes — served in Rust.
//! 4. Everything else, including non-migrated `/api/*` — reverse-proxied to the
//!    Next.js UI process. HTTP upgrades (Next.js dev HMR) are tunnelled byte for
//!    byte instead.
//!
//! Step 4 is the temporary proxy. It disappears in slice S13, when the last
//! route has moved to Rust and Next.js only serves static UI assets.

use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::header::{CACHE_CONTROL, CONNECTION, HOST, UPGRADE};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, Uri};
use axum::middleware::Next;
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::get;
use axum::{Extension, Router};
use bytes::Bytes;
use http_body_util::Empty;
use hyper_util::rt::TokioIo;

use betaclaw_core::auth::policy::CLIENT_LOOPBACK_HEADER;

use crate::auth_gate::auth_gate_middleware;
#[cfg(debug_assertions)]
mod avatar_preview;
use crate::families::cutover::ProxyFallback;
use crate::routes;
use crate::state::SharedState;

/// Upstream hop-by-hop headers that must not be forwarded.
///
/// RFC 9110 section 7.6.1 lists connection-specific headers; forwarding them
/// corrupts the upstream connection.
const HOP_BY_HOP: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

/// Upper bound for a buffered proxied request body. Matches the WebSocket payload
/// ceiling so attachment uploads behave the same on both paths.
const PROXY_MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

pub fn build_router(state: SharedState) -> Router {
    build_router_with_env(
        state,
        std::env::var("BETACLAW_UI_MODE").ok().as_deref(),
        std::env::var("NODE_ENV").as_deref() == Ok("production"),
        std::env::var_os("BETACLAW_DEV_GATEWAY_PORT").as_deref(),
    )
}

#[derive(Clone, Copy)]
pub(crate) struct CreatorPreview;

pub(crate) fn build_router_with_env(
    state: SharedState,
    ui_mode: Option<&str>,
    production: bool,
    published: Option<&std::ffi::OsStr>,
) -> Router {
    let local_proxy = state.config.hostname == "127.0.0.1" && ui_mode == Some("proxy");
    let dev_port = development_port(
        production,
        published,
        local_proxy.then_some(state.config.port),
    );
    // Fallback for families that are switched to the proxy. The cutover gate reads it
    // from the request.
    let proxy = ProxyFallback::new({
        let state = state.clone();
        move |request: Request| proxy_to_upstream(State(state.clone()), request)
    });
    let router = Router::new()
        // Infrastructure endpoint. Deliberately outside `/api` so it cannot be
        // confused with the public API contract.
        .route("/__rust/health", get(rust_health))
        .route("/ws", get(crate::ws::handler))
        // Migrated routes. The list is explicit so the migration surface is
        // reviewable at a glance; see docs/RUST_MIGRATION.md.
        .merge(routes::router())
        .fallback(crate::static_ui::static_fallback)
        // Family services and the cutover switch. The layers wrap every route merged
        // above, so they are attached after the merge.
        .layer(Extension(state.cutover.clone()))
        .layer(Extension(proxy))
        .layer(Extension(state.master.clone()))
        .layer(Extension(state.skills.clone()))
        .layer(Extension(state.stats.clone()))
        .layer(Extension(state.ops.clone()))
        .layer(Extension(state.tasks.clone()));
    #[cfg(debug_assertions)]
    let router = if let Some(port) =
        dev_port.filter(|_| local_proxy && !state.config.require_auth && !state.config.demo_mode)
    {
        router
            .route(
                "/__rust/master-preview/{asset}",
                avatar_preview::routes(port),
            )
            .layer(Extension(CreatorPreview))
    } else {
        router
    };
    let router = match state.channels.get() {
        Some(channels) => router.layer(Extension(channels.clone())),
        None => router,
    };
    router
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth_gate_middleware,
        ))
        .layer(axum::middleware::from_fn(move |request, next| {
            browser_cache_policy(dev_port, request, next)
        }))
        .layer(tower_http::trace::TraceLayer::new_for_http())
        .with_state(state)
}

fn development_port(
    production: bool,
    published: Option<&std::ffi::OsStr>,
    native: Option<u16>,
) -> Option<u16> {
    if production {
        return None;
    }
    // Docker can expose a different port than the one the gateway binds.
    let port = match published {
        Some(value) => value.to_str()?.parse().ok()?,
        None => native?,
    };
    (port != 0).then_some(port)
}

async fn browser_cache_policy(dev_port: Option<u16>, request: Request, next: Next) -> Response {
    let path = request.uri().path();
    let api = path == "/api" || path.starts_with("/api/");
    let no_store = api || dev_port.is_some() || path == "/__rust/health";
    let mut response = match dev_port.and_then(|port| dev_browser_response(port, &request, api)) {
        Some(response) => response,
        None => next.run(request).await,
    };
    if no_store {
        let current = response
            .headers()
            .get(CACHE_CONTROL)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        if !current
            .split(',')
            .any(|v| v.trim().eq_ignore_ascii_case("no-store"))
        {
            let policy = if current.contains("no-transform") {
                "private, no-store, no-transform"
            } else {
                "private, no-store"
            };
            response
                .headers_mut()
                .insert(CACHE_CONTROL, HeaderValue::from_static(policy));
        }
    }
    response
}

fn dev_browser_response(port: u16, request: &Request, api: bool) -> Option<Response> {
    let headers = request.headers();
    let destination = headers.get("sec-fetch-dest").and_then(|v| v.to_str().ok());
    // Prevent new service workers without disabling regular Web Workers.
    if destination == Some("serviceworker") || headers.contains_key("service-worker") {
        return Some(StatusCode::FORBIDDEN.into_response());
    }
    if api || destination != Some("document") || request.method() != axum::http::Method::GET {
        return None;
    }
    let authority = headers
        .get(HOST)?
        .to_str()
        .ok()?
        .parse::<axum::http::uri::Authority>()
        .ok()?;
    if !matches!(
        authority.host(),
        "127.0.0.1" | "localhost" | "[::1]" | "0.0.0.0"
    ) {
        return None;
    }
    let target = format!(
        "http://betaclaw.localhost:{port}{}",
        request.uri().path_and_query()?.as_str()
    );
    Some(Redirect::temporary(&target).into_response())
}

async fn rust_health(State(state): State<SharedState>) -> Response {
    let registry: Arc<_> = state.registry.clone();
    let connections = registry.connection_count();
    let payload = serde_json::json!({
        "ok": true,
        "service": "betaclaw-gateway",
        "upstream": state.config.upstream_origin,
        "activeWebsocketSessions": connections,
    });
    (StatusCode::OK, axum::Json(payload)).into_response()
}

/// Forwards the request to the Next.js UI process.
///
/// The loopback marker is always re-derived from the real TCP peer before the
/// request leaves this process. A client-supplied value is dropped, exactly as
/// `applyClientLoopbackMarker` does in `server.ts:110`.
pub(crate) async fn proxy_to_upstream(
    State(state): State<SharedState>,
    request: Request,
) -> Response {
    if is_upgrade_request(request.headers()) {
        return proxy_upgrade(&state, request).await;
    }

    let peer = request
        .extensions()
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|info| info.0.ip());

    let (parts, body) = request.into_parts();
    let uri: Uri = parts.uri.clone();
    let upstream = build_upstream_uri(&state.config.upstream_origin, &uri);
    let upstream_text = upstream.to_string();

    let Ok(upstream_url) = upstream_text.parse::<reqwest::Url>() else {
        tracing::error!(upstream = %upstream_text, "Configured upstream origin is not a valid URL");
        return proxy_unavailable();
    };

    // reqwest must own the request body, and it cannot borrow axum's stream.
    // Buffering is acceptable because the not-yet-migrated surface is JSON
    // request bodies plus attachments; the ceiling matches the WebSocket payload
    // limit so uploads behave the same on both paths.
    let bytes = match axum::body::to_bytes(body, PROXY_MAX_BODY_BYTES).await {
        Ok(bytes) => bytes,
        Err(error) => {
            tracing::warn!(error = %error, "Failed to buffer proxied request body");
            return proxy_unavailable();
        }
    };

    let mut forward_headers = reqwest::header::HeaderMap::new();
    for (name, value) in parts.headers.iter() {
        if is_hop_by_hop(name.as_str()) {
            continue;
        }
        forward_headers.append(name.clone(), value.clone());
    }
    // Drop any client-supplied marker, then re-derive it from the socket peer.
    // Absence of the header is how a non-loopback peer is signalled.
    forward_headers.remove(CLIENT_LOOPBACK_HEADER);
    if let Some(ip) = peer {
        if betaclaw_core::auth::policy::is_loopback_address(Some(&ip.to_string())) {
            forward_headers.insert(
                HeaderName::from_static(CLIENT_LOOPBACK_HEADER),
                HeaderValue::from_static("1"),
            );
        }
    }
    // The upstream must see the original authority, not the rewritten absolute
    // URI.
    if let Some(host) = authority_header(&uri) {
        forward_headers.insert(axum::http::header::HOST, host);
    }

    let builder = state
        .upstream
        .request(parts.method.clone(), upstream_url)
        .headers(forward_headers)
        .body(bytes);

    let upstream_response = match builder.send().await {
        Ok(response) => response,
        Err(error) => {
            tracing::error!(error = %error, upstream = %upstream_text, "Upstream request failed");
            return proxy_unavailable();
        }
    };

    let status = upstream_response.status();
    let mut builder = Response::builder().status(status);
    for (name, value) in upstream_response.headers().iter() {
        if is_hop_by_hop(name.as_str()) || name.as_str() == "content-length" {
            continue;
        }
        builder = builder.header(name.clone(), value.clone());
    }

    let bytes = match upstream_response.bytes().await {
        Ok(bytes) => bytes,
        Err(error) => {
            tracing::error!(error = %error, "Failed to read upstream body");
            return proxy_unavailable();
        }
    };

    match builder.body(Body::from(bytes)) {
        Ok(response) => response,
        Err(error) => {
            tracing::error!(error = %error, "Failed to build upstream response");
            proxy_unavailable()
        }
    }
}

/// Tunnels an HTTP upgrade (WebSocket, used by Next.js dev HMR) to the UI.
///
/// reqwest does not expose the upgraded socket, so this hop speaks hyper
/// directly. When both sides answer 101 the two sockets are piped byte for byte.
async fn proxy_upgrade(state: &SharedState, mut request: Request) -> Response {
    let peer = request
        .extensions()
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|info| info.0.ip());

    let upstream = build_upstream_uri(&state.config.upstream_origin, request.uri());
    let Some(authority) = upstream.authority() else {
        return proxy_unavailable();
    };
    let port = authority.port_u16().unwrap_or(80);
    let Ok(stream) = tokio::net::TcpStream::connect((authority.host(), port)).await else {
        tracing::error!(upstream = %upstream, "Upgrade target is unreachable");
        return proxy_unavailable();
    };
    let Ok((mut sender, connection)) =
        hyper::client::conn::http1::handshake(TokioIo::new(stream)).await
    else {
        return proxy_unavailable();
    };
    tokio::spawn(async move {
        if let Err(error) = connection.with_upgrades().await {
            tracing::debug!(error = %error, "Upgrade connection to the UI closed");
        }
    });

    // Same marker rule as the plain proxy path: client value dropped, re-derived
    // from the socket peer. Connection and Upgrade must stay, the handshake needs them.
    let mut headers = request.headers().clone();
    headers.remove(CLIENT_LOOPBACK_HEADER);
    if let Some(ip) = peer {
        if betaclaw_core::auth::policy::is_loopback_address(Some(&ip.to_string())) {
            headers.insert(
                HeaderName::from_static(CLIENT_LOOPBACK_HEADER),
                HeaderValue::from_static("1"),
            );
        }
    }
    let path = request
        .uri()
        .path_and_query()
        .cloned()
        .map(Uri::from)
        .unwrap_or_else(|| Uri::from_static("/"));
    let mut upstream_request = hyper::Request::new(Empty::<Bytes>::new());
    *upstream_request.method_mut() = request.method().clone();
    *upstream_request.uri_mut() = path;
    *upstream_request.headers_mut() = headers;

    let mut upstream_response = match sender.send_request(upstream_request).await {
        Ok(response) => response,
        Err(error) => {
            tracing::error!(error = %error, upstream = %upstream, "Upgrade request to the UI failed");
            return proxy_unavailable();
        }
    };

    if upstream_response.status() != StatusCode::SWITCHING_PROTOCOLS {
        return relay_plain_response(upstream_response);
    }

    let upstream_upgrade = hyper::upgrade::on(&mut upstream_response);
    let client_upgrade = hyper::upgrade::on(&mut request);
    tokio::spawn(async move {
        match tokio::try_join!(client_upgrade, upstream_upgrade) {
            Ok((client, upstream)) => {
                let mut client = TokioIo::new(client);
                let mut upstream = TokioIo::new(upstream);
                if let Err(error) = tokio::io::copy_bidirectional(&mut client, &mut upstream).await
                {
                    tracing::debug!(error = %error, "Tunnelled upgrade closed");
                }
            }
            Err(error) => tracing::warn!(error = %error, "Upgrade handshake failed"),
        }
    });

    let (parts, _) = upstream_response.into_parts();
    let mut response = Response::new(Body::empty());
    *response.status_mut() = parts.status;
    *response.headers_mut() = parts.headers;
    response
}

/// Passes a non-101 answer from the UI to the client, minus hop-by-hop headers.
fn relay_plain_response(response: hyper::Response<hyper::body::Incoming>) -> Response {
    let (mut parts, body) = response.into_parts();
    let mut headers = HeaderMap::new();
    for (name, value) in parts.headers.iter() {
        if !is_hop_by_hop(name.as_str()) {
            headers.append(name.clone(), value.clone());
        }
    }
    parts.headers = headers;
    Response::from_parts(parts, Body::new(body))
}

/// An upgrade needs both `Connection: upgrade` and an `Upgrade` header (RFC 9110 7.8).
fn is_upgrade_request(headers: &HeaderMap) -> bool {
    headers.contains_key(UPGRADE)
        && headers.get_all(CONNECTION).iter().any(|value| {
            value.to_str().is_ok_and(|text| {
                text.split(',')
                    .any(|token| token.trim().eq_ignore_ascii_case("upgrade"))
            })
        })
}

fn is_hop_by_hop(name: &str) -> bool {
    HOP_BY_HOP.contains(&name)
}

fn proxy_unavailable() -> Response {
    (
        StatusCode::BAD_GATEWAY,
        axum::Json(serde_json::json!({ "error": "Upstream UI service is unavailable" })),
    )
        .into_response()
}

/// Rebuilds the `Host` header from the original request target.
fn authority_header(uri: &Uri) -> Option<HeaderValue> {
    let host = uri.host()?;
    let value = match uri.port_u16() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    };
    HeaderValue::from_str(&value).ok()
}

/// Builds the upstream absolute URI from the original request target.
///
/// Query strings must survive the hop; the UI depends on them for pagination
/// and OAuth callbacks. Trailing slashes are collapsed so a configured origin
/// like `http://host:3001/` does not produce a doubled separator.
fn build_upstream_uri(origin: &str, uri: &Uri) -> Uri {
    let base = origin.trim_end_matches('/');
    let path = uri.path();
    let normalized_path = if path.is_empty() { "/" } else { path };
    let query = uri
        .query()
        .map(|value| format!("?{value}"))
        .unwrap_or_default();
    let candidate = format!("{base}{normalized_path}{query}");
    candidate.parse().unwrap_or_else(|_| {
        format!("{base}/")
            .parse()
            .expect("configured upstream origin is a valid URI base")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn development_port_only_falls_back_when_unset() {
        assert_eq!(development_port(false, None, Some(3000)), Some(3000));
        assert_eq!(development_port(false, None, None), None);
        assert_eq!(development_port(false, None, Some(0)), None);
        assert_eq!(
            development_port(true, Some("3002".as_ref()), Some(3000)),
            None
        );
        for invalid in ["", "0", "65536", "3002/path"] {
            assert_eq!(
                development_port(false, Some(invalid.as_ref()), Some(3000)),
                None
            );
        }
    }

    #[cfg(debug_assertions)]
    #[tokio::test]
    async fn preview_uses_the_redirect_port_for_host_and_origin() {
        use tower::ServiceExt;
        let port = development_port(false, Some("3002".as_ref()), Some(3000)).unwrap();
        let router = Router::new()
            .route("/{asset}", avatar_preview::routes(port))
            .layer(axum::middleware::from_fn(move |req, next| {
                browser_cache_policy(Some(port), req, next)
            }));
        let document = Request::builder()
            .header(HOST, "localhost:3002")
            .header("sec-fetch-dest", "document")
            .body(Body::empty())
            .unwrap();
        let redirect = router.clone().oneshot(document).await.unwrap();
        assert_eq!(
            redirect.headers()["location"],
            "http://betaclaw.localhost:3002/"
        );

        // Empty voice input reaches validation on Windows without starting a process.
        for (method, path, host, origin, status) in [
            ("GET", "/motion.json", 3002, 3002, 200),
            ("GET", "/motion.json", 3000, 3002, 404),
            ("POST", "/voice-de", 3002, 3000, 404),
            (
                "POST",
                "/voice-de",
                3002,
                3002,
                if cfg!(windows) { 400 } else { 404 },
            ),
        ] {
            let request = Request::builder()
                .method(method)
                .uri(path)
                .header(HOST, format!("betaclaw.localhost:{host}"))
                .header("origin", format!("http://betaclaw.localhost:{origin}"))
                .header("sec-fetch-site", "same-origin")
                .header(CLIENT_LOOPBACK_HEADER, "1")
                .body(Body::empty())
                .unwrap();
            assert_eq!(
                router.clone().oneshot(request).await.unwrap().status(),
                status
            );
        }
    }

    #[tokio::test]
    async fn dev_origin_separates_documents_and_rejects_service_workers_only() {
        use tower::ServiceExt;
        let router = Router::new()
            .fallback(|| async { "asset" })
            .layer(axum::middleware::from_fn(|req, next| {
                browser_cache_policy(Some(3002), req, next)
            }));
        for (host, dest, path, status) in [
            ("127.0.0.1:3002", "document", "/login?from=test", 307),
            ("localhost:3002", "document", "/api/config", 200),
            ("betaclaw.localhost:3002", "document", "/", 200),
            ("betaclaw.localhost:3002", "serviceworker", "/sw.js", 403),
            ("betaclaw.localhost:3002", "worker", "/worker.js", 200),
            ("betaclaw.localhost:3002", "script", "/app.js", 200),
            ("example.org", "document", "/", 200),
        ] {
            let request = Request::builder()
                .uri(path)
                .header(HOST, host)
                .header("sec-fetch-dest", dest)
                .body(Body::empty())
                .unwrap();
            let response = router.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), status);
            assert_eq!(response.headers()[CACHE_CONTROL], "private, no-store");
            if status == 307 {
                assert_eq!(
                    response.headers()["location"],
                    "http://betaclaw.localhost:3002/login?from=test"
                );
            }
        }
    }

    #[tokio::test]
    async fn api_cache_policy_covers_errors_and_preserves_static_and_stream_headers() {
        use tower::ServiceExt;
        let router = Router::new()
            .route(
                "/api/events",
                get(|| async { [(CACHE_CONTROL, "no-cache, no-transform")] }),
            )
            .route(
                "/app.js",
                get(|| async { [(CACHE_CONTROL, "public, immutable")] }),
            )
            .layer(axum::middleware::from_fn(|req, next| {
                browser_cache_policy(None, req, next)
            }));
        for (path, expected) in [
            ("/api/events", "private, no-store, no-transform"),
            ("/api/missing", "private, no-store"),
            ("/app.js", "public, immutable"),
        ] {
            let request = Request::builder().uri(path).body(Body::empty()).unwrap();
            let response = router.clone().oneshot(request).await.unwrap();
            assert_eq!(response.headers()[CACHE_CONTROL], expected);
        }
    }

    #[test]
    fn upstream_uri_preserves_path_and_query() {
        let uri: Uri = "/api/logs?limit=5&before=2024".parse().unwrap();
        let upstream = build_upstream_uri("http://127.0.0.1:3001", &uri);
        assert_eq!(upstream.path(), "/api/logs");
        assert_eq!(upstream.query(), Some("limit=5&before=2024"));
    }

    #[test]
    fn upstream_uri_handles_missing_query() {
        let uri: Uri = "/".parse().unwrap();
        let upstream = build_upstream_uri("http://127.0.0.1:3001/", &uri);
        assert_eq!(upstream.to_string(), "http://127.0.0.1:3001/");
    }

    #[test]
    fn upstream_uri_collapses_trailing_slash_on_origin() {
        let uri: Uri = "/login".parse().unwrap();
        // A configured origin with a trailing slash must not double the
        // separator, which would 404 every request.
        let with_slash = build_upstream_uri("http://127.0.0.1:3001/", &uri);
        let without_slash = build_upstream_uri("http://127.0.0.1:3001", &uri);
        assert_eq!(with_slash, without_slash);
        assert_eq!(with_slash.path(), "/login");
    }

    #[test]
    fn upstream_uri_defaults_to_root_for_empty_path() {
        let uri: Uri = "/".parse().unwrap();
        let upstream = build_upstream_uri("http://127.0.0.1:3001", &uri);
        assert!(upstream.path().starts_with('/'));
    }

    #[test]
    fn upgrade_needs_both_connection_token_and_upgrade_header() {
        let mut headers = HeaderMap::new();
        headers.insert(UPGRADE, HeaderValue::from_static("websocket"));
        headers.insert(CONNECTION, HeaderValue::from_static("keep-alive, Upgrade"));
        assert!(is_upgrade_request(&headers));

        headers.remove(CONNECTION);
        assert!(!is_upgrade_request(&headers));

        let plain = HeaderMap::new();
        assert!(!is_upgrade_request(&plain));
    }

    #[test]
    fn hop_by_hop_headers_are_listed() {
        assert!(HOP_BY_HOP.contains(&"transfer-encoding"));
        assert!(HOP_BY_HOP.contains(&"upgrade"));
        assert!(!HOP_BY_HOP.contains(&"content-type"));
    }
}
