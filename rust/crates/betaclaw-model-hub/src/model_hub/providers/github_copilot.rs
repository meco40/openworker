//! Legacy account ID for GitHub Models, retired on 2026-07-30.
//! https://docs.github.com/en/github-models

use crate::model_hub::http::{BoxFuture, HttpError};
use crate::model_hub::openai_compatible::DispatchOptions;
use crate::model_hub::types::{
    ConnectivityResult, FetchedModel, GatewayRequest, GatewayResponse, ProviderExecutionContext,
};

use super::{ProviderAdapter, ProviderCall};

pub const PROVIDER_ID: &str = "github-copilot";
const RETIRED: &str = "GitHub Models was retired on July 30, 2026. Select another provider.";

#[derive(Debug, Clone, Copy, Default)]
pub struct GithubCopilotAdapter;

impl ProviderAdapter for GithubCopilotAdapter {
    fn id(&self) -> &'static str {
        PROVIDER_ID
    }

    fn fetch_models<'a>(
        &'a self,
        _context: &'a ProviderExecutionContext,
        _call: &'a ProviderCall<'_>,
    ) -> BoxFuture<'a, Result<Vec<FetchedModel>, HttpError>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn test_connectivity<'a>(
        &'a self,
        _context: &'a ProviderExecutionContext,
        _call: &'a ProviderCall<'_>,
        _model: Option<&'a str>,
    ) -> BoxFuture<'a, ConnectivityResult> {
        Box::pin(async { ConnectivityResult::failed(RETIRED) })
    }

    fn dispatch_gateway<'a>(
        &'a self,
        _context: &'a ProviderExecutionContext,
        _call: &'a ProviderCall<'_>,
        request: &'a GatewayRequest,
        _options: &'a DispatchOptions,
    ) -> BoxFuture<'a, Result<GatewayResponse, HttpError>> {
        Box::pin(async move {
            Ok(GatewayResponse::failure(
                &request.model,
                PROVIDER_ID,
                RETIRED,
            ))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model_hub::env::EnvOverrides;
    use crate::model_hub::http::UnreachableTransport;
    use crate::model_hub::openai_compatible::NOOP_ATTACHMENT_STORE;
    use crate::model_hub::provider_catalog::find_provider;
    use crate::model_hub::repository::encrypted_secret_input;
    use crate::model_hub::types::{ProviderAccountRecord, ProviderAuthMethod};
    fn context(secret: &str) -> ProviderExecutionContext {
        ProviderExecutionContext {
            provider: find_provider(PROVIDER_ID)
                .expect("github-copilot is in the catalog")
                .clone(),
            account: ProviderAccountRecord {
                id: "acc-gh".to_string(),
                provider_id: PROVIDER_ID.to_string(),
                label: "github".to_string(),
                auth_method: ProviderAuthMethod::Oauth,
                secret_masked: "****".to_string(),
                has_refresh_token: false,
                created_at: "2026-01-01T00:00:00.000Z".to_string(),
                updated_at: "2026-01-01T00:00:00.000Z".to_string(),
                last_check_at: None,
                last_check_ok: None,
                last_check_message: None,
                encrypted_secret: encrypted_secret_input(
                    "aes-256-gcm",
                    "default",
                    "iv",
                    "cipher",
                    "tag",
                ),
                encrypted_refresh_token: None,
            },
            secret: secret.to_string(),
        }
    }

    #[tokio::test]
    async fn legacy_accounts_cannot_connect_or_dispatch() {
        let context = context("gh");
        let call = ProviderCall {
            transport: &UnreachableTransport,
            attachments: &NOOP_ATTACHMENT_STORE,
            env: &EnvOverrides::new(),
        };
        assert!(context.provider.auth_methods.is_empty());
        assert!(GithubCopilotAdapter
            .fetch_models(&context, &call)
            .await
            .unwrap()
            .is_empty());
        let check = GithubCopilotAdapter
            .test_connectivity(&context, &call, None)
            .await;
        assert!(!check.ok);
        assert_eq!(check.message, RETIRED);
        let response = GithubCopilotAdapter
            .dispatch_gateway(
                &context,
                &call,
                &GatewayRequest::new("gpt-4o", vec![]),
                &DispatchOptions::default(),
            )
            .await
            .unwrap();
        assert!(!response.ok);
        assert_eq!(response.error.as_deref(), Some(RETIRED));
    }
}
