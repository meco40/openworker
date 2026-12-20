//! The WhatsApp bridge ingest: sender allow list, message id, attachments.

use super::*;

/// The part of the WhatsApp webhook that follows the secret check. Returns early,
/// without touching the account, for a message that is not taken.
pub(super) async fn ingest_whatsapp(
    state: &SharedState,
    services: &Services,
    payload: &Value,
    account: &str,
) -> Result<(), String> {
    let Some(envelope) = normalize_whatsapp(payload) else {
        return Ok(());
    };
    let allow_from = resolve_allow_from(services, account)?;
    let sender = non_empty_text(payload, "from").unwrap_or_else(|| envelope.chat_id.clone());
    if !is_sender_allowed(&services.env, &sender, &allow_from) {
        return Ok(());
    }

    let scoped_chat =
        scope_bridge_external_chat_id(account, &envelope.chat_id).map_err(|error| error.0)?;
    let dedupe_id = envelope
        .message_id
        .clone()
        .unwrap_or_else(|| fallback_message_id(payload, account));

    let conversation = services
        .db
        .get_or_create_conversation(ChannelType::WhatsApp.as_str(), &scoped_chat)
        .map_err(|error| error.to_string())?;
    let persona_slug = match conversation.persona_id.as_deref() {
        Some(persona_id) => state
            .personas
            .lock()
            .await
            .get_persona(persona_id)
            .map_err(|error| error.to_string())?
            .map(|persona| persona.slug),
        None => None,
    };

    let mut stored = Vec::new();
    for entry in attachment_entries(payload) {
        let name = text_of(entry, "name").unwrap_or("attachment").to_string();
        let incoming = match text_of(entry, "dataUrl").filter(|value| !value.trim().is_empty()) {
            Some(data_url) => IncomingAttachment {
                name,
                mime_type: text_of(entry, "type").unwrap_or("").to_string(),
                size: entry_size(entry),
                data_url: data_url.to_string(),
            },
            None => {
                let Some(url) = text_of(entry, "url").filter(|value| !value.trim().is_empty())
                else {
                    continue;
                };
                if !env_flag(&services.env, "WHATSAPP_WEBHOOK_FETCH_MEDIA") {
                    continue;
                }
                match fetch_attachment(
                    services.transport.as_ref(),
                    &services.env,
                    url,
                    text_of(entry, "type"),
                )
                .await
                {
                    Ok(fetched) => IncomingAttachment {
                        name,
                        mime_type: fetched.mime_type,
                        size: fetched.size,
                        data_url: fetched.data_url,
                    },
                    Err(error) => {
                        tracing::warn!(%error, "WhatsApp attachment fetch skipped");
                        continue;
                    }
                }
            }
        };
        let persisted = services.attachments.persist(
            &format!("channel:whatsapp:{account}"),
            &scoped_chat,
            persona_slug.as_deref(),
            &incoming,
        )?;
        stored.push(persisted);
    }

    let params = InboundParams {
        platform: ChannelType::WhatsApp,
        external_chat_id: scoped_chat,
        content: envelope.content,
        sender_name: Some(
            envelope
                .sender_name
                .unwrap_or_else(|| "WhatsApp User".to_string()),
        ),
        external_msg_id: envelope.message_id,
        user_id: None,
        client_message_id: Some(dedupe_id),
        attachment_metadata: metadata_for(&stored),
        on_stream_delta: None,
        opts: InboundOptions::default(),
    };
    services
        .inbound
        .handle_inbound(params)
        .await
        .map_err(|error| error.to_string())?;

    upsert_bridge_account(
        services.db.as_ref(),
        BridgeChannel::WhatsApp,
        &BridgeAccountUpsert {
            account_id: Some(account.to_string()),
            pairing_status: Some("connected".to_string()),
            touch_last_seen: true,
            ..BridgeAccountUpsert::default()
        },
        Utc::now(),
    )
    .map_err(|error| error.0)?;
    Ok(())
}

/// The fields of `normalizeWhatsAppInbound` that the route uses.
pub(super) struct WhatsAppEnvelope {
    pub(super) chat_id: String,
    pub(super) content: String,
    pub(super) sender_name: Option<String>,
    pub(super) message_id: Option<String>,
}

/// `normalizeWhatsAppInbound`: the body or text, and the chat or sender. A message
/// without either is not taken.
pub(super) fn normalize_whatsapp(payload: &Value) -> Option<WhatsAppEnvelope> {
    let content = trimmed_text(payload, "body").or_else(|| trimmed_text(payload, "text"))?;
    let chat_id = trimmed_text(payload, "chatId").or_else(|| trimmed_text(payload, "from"))?;
    Some(WhatsAppEnvelope {
        chat_id,
        content,
        sender_name: non_empty_text(payload, "senderName")
            .or_else(|| non_empty_text(payload, "from")),
        message_id: trimmed_text(payload, "messageId").or_else(|| trimmed_text(payload, "id")),
    })
}

/// The allow list of an account: its own entries, then `WHATSAPP_ALLOW_FROM_<ACCOUNT>`
/// and `WHATSAPP_ALLOW_FROM`. Entries are lowercased and stripped of whitespace.
pub(super) fn resolve_allow_from(
    services: &Services,
    account: &str,
) -> Result<Vec<String>, String> {
    let stored = read_bridge_account_allow_from(
        services.db.as_ref(),
        BridgeChannel::WhatsApp,
        Some(account),
    )
    .map_err(|error| error.0)?;
    let sanitized: String = account
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() {
                ch.to_ascii_uppercase()
            } else {
                '_'
            }
        })
        .collect();
    let account_env = services
        .env
        .get(&format!("WHATSAPP_ALLOW_FROM_{sanitized}"))
        .unwrap_or_default();
    let global_env = services.env.get("WHATSAPP_ALLOW_FROM").unwrap_or_default();

    let mut entries: Vec<String> = Vec::new();
    let from_env = [account_env.as_str(), global_env.as_str()].join(",");
    for entry in stored
        .into_iter()
        .chain(from_env.split(',').map(normalize_sender))
    {
        if !entry.is_empty() && !entries.contains(&entry) {
            entries.push(entry);
        }
    }
    Ok(entries)
}

/// `isSenderAllowed`. With an empty list every sender is allowed outside
/// production, or in production with `ALLOW_OPEN_WHATSAPP_INBOUND=true`.
pub(super) fn is_sender_allowed(env: &ChannelEnv, sender: &str, allow_from: &[String]) -> bool {
    if allow_from.is_empty() {
        return env.get("NODE_ENV").as_deref() != Some("production")
            || env.get("ALLOW_OPEN_WHATSAPP_INBOUND").as_deref() == Some("true");
    }
    let normalized = normalize_sender(sender);
    !normalized.is_empty() && allow_from.contains(&normalized)
}

/// `normalizeSender`: trimmed, lowercased, without any whitespace.
pub(super) fn normalize_sender(value: &str) -> String {
    value
        .trim()
        .to_lowercase()
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .collect()
}

/// `buildFallbackMessageId`: `wa-auto-` plus the SHA-1 of the seed, as in TypeScript,
/// so a redelivery gets the same id in both runtimes.
pub(super) fn fallback_message_id(payload: &Value, account: &str) -> String {
    let chat = text_of(payload, "chatId")
        .or_else(|| text_of(payload, "from"))
        .unwrap_or("");
    let timestamp = match payload.get("timestamp") {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(number)) => number_text(number),
        _ => String::new(),
    };
    let seed = [
        account,
        chat,
        text_of(payload, "body").unwrap_or(""),
        timestamp.as_str(),
    ]
    .join("|");
    format!("wa-auto-{}", sha1_hex(seed.as_bytes()))
}

/// `String(value || '')` for a JSON number: zero reads as absent, and an integral
/// value has no decimal point.
pub(super) fn number_text(number: &serde_json::Number) -> String {
    match number.as_f64() {
        Some(0.0) => String::new(),
        Some(value) if value.fract() == 0.0 && value.abs() < 1e21 => {
            format!("{}", value as i128)
        }
        Some(value) => value.to_string(),
        None => String::new(),
    }
}

/// SHA-1 of `data` as lowercase hex. The gateway has no SHA-1 crate, and the
/// workspace may not gain one, so the digest is computed here (FIPS 180-4).
pub(super) fn sha1_hex(data: &[u8]) -> String {
    let mut state: [u32; 5] = [
        0x6745_2301,
        0xEFCD_AB89,
        0x98BA_DCFE,
        0x1032_5476,
        0xC3D2_E1F0,
    ];
    let mut message = data.to_vec();
    let bit_length = (data.len() as u64).wrapping_mul(8);
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_length.to_be_bytes());

    for block in message.chunks_exact(64) {
        let mut words = [0u32; 80];
        for (index, word) in block.chunks_exact(4).enumerate() {
            words[index] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for index in 16..80 {
            words[index] =
                (words[index - 3] ^ words[index - 8] ^ words[index - 14] ^ words[index - 16])
                    .rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = state;
        for (index, word) in words.iter().enumerate() {
            let (mix, constant) = match index {
                0..=19 => ((b & c) | (!b & d), 0x5A82_7999),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(mix)
                .wrapping_add(e)
                .wrapping_add(constant)
                .wrapping_add(*word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        for (slot, value) in state.iter_mut().zip([a, b, c, d, e]) {
            *slot = slot.wrapping_add(value);
        }
    }
    state.iter().map(|word| format!("{word:08x}")).collect()
}

/// A remote attachment, read through the SSRF guard.
pub(super) struct FetchedAttachment {
    pub(super) data_url: String,
    pub(super) mime_type: String,
    pub(super) size: u64,
}

/// `fetchAttachmentDataUrl`. The host must be listed in
/// `WHATSAPP_WEBHOOK_MEDIA_ALLOWED_HOSTS`. The guard refuses private addresses and
/// redirects, and the body is capped at `MAX_ATTACHMENT_BYTES`. The caller skips the
/// attachment on any error.
pub(super) async fn fetch_attachment(
    transport: &dyn HttpTransport,
    env: &ChannelEnv,
    url: &str,
    declared_type: Option<&str>,
) -> Result<FetchedAttachment, String> {
    let parsed = parse_http_url(url).map_err(|error| error.to_string())?;
    let allowed: Vec<String> = env
        .get("WHATSAPP_WEBHOOK_MEDIA_ALLOWED_HOSTS")
        .unwrap_or_default()
        .split(',')
        .map(|entry| entry.trim().to_lowercase())
        .filter(|entry| !entry.is_empty())
        .collect();
    if allowed.is_empty() {
        return Err(
            "Remote attachment fetching requires WHATSAPP_WEBHOOK_MEDIA_ALLOWED_HOSTS.".to_string(),
        );
    }
    let hostname = host_text(&parsed.host);
    if !allowed.contains(&hostname) {
        return Err(format!("Attachment host is not allowed: {hostname}"));
    }

    let timeout_ms = env
        .get("WHATSAPP_WEBHOOK_MEDIA_TIMEOUT_MS")
        .and_then(|value| value.trim().parse::<u64>().ok())
        .unwrap_or(5_000);
    let request = HttpRequest::get(url)
        .timeout_ms(timeout_ms)
        .max_body_bytes(MAX_ATTACHMENT_BYTES);
    let guarded = fetch_with_ssrf_guard(transport, &SystemResolver, request, 0)
        .await
        .map_err(|error| error.to_string())?;
    let response = guarded.response;
    if !response.is_ok() {
        return Err(format!(
            "Attachment fetch failed with status {}.",
            response.status.as_u16()
        ));
    }
    if response.body_bytes.len() > MAX_ATTACHMENT_BYTES {
        return Err(format!(
            "Attachment is too large (max {MAX_ATTACHMENT_BYTES} bytes)."
        ));
    }

    let mime_type = declared_type
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            response
                .header("content-type")
                .split(';')
                .next()
                .map(str::trim)
                .filter(|value| !value.is_empty())
        })
        .unwrap_or("application/octet-stream")
        .to_string();
    let size = response.body_bytes.len() as u64;
    let data_url = format!(
        "data:{mime_type};base64,{}",
        STANDARD.encode(&response.body_bytes)
    );
    Ok(FetchedAttachment {
        data_url,
        mime_type,
        size,
    })
}

/// The hostname as `URL.hostname` prints it: IPv6 in brackets.
pub(super) fn host_text(host: &Host) -> String {
    match host {
        Host::Domain(name) => name.clone(),
        Host::Ipv4(address) => address.to_string(),
        Host::Ipv6(address) => format!("[{address}]"),
    }
}

/// The declared size of an attachment entry: a finite, non-negative number, floored.
pub(super) fn entry_size(entry: &Value) -> u64 {
    entry
        .get("size")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .map_or(0, |value| value.max(0.0) as u64)
}

/// `attachments` followed by `attachment`, the entries that are objects.
pub(super) fn attachment_entries(payload: &Value) -> Vec<&Value> {
    let mut entries: Vec<&Value> = payload
        .get("attachments")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter(|item| item.is_object()).collect())
        .unwrap_or_default();
    if let Some(single) = payload.get("attachment").filter(|item| item.is_object()) {
        entries.push(single);
    }
    entries
}
