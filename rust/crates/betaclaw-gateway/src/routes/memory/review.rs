use super::*;

/// The caller identity always comes from the authenticated gateway, including
/// when a client supplies a userId inside the arguments.
pub(super) async fn review(
    state: &SharedState,
    user_id: String,
    args: &Map<String, Value>,
    change: bool,
) -> Result<Value, ApiError> {
    use betaclaw_core::world_model::db::{NormalizedScope, PgValue};
    let scope = NormalizedScope {
        user_id,
        persona_id: parse_persona_id(args.get("personaId"))?,
        workspace_id: parse_optional_workspace_id(args.get("workspaceId"))?.unwrap_or_default(),
    };
    let config = resolve_world_model_config(&std::env::vars().collect());
    if !config.mode.is_canonical() {
        return Err(ApiError::Unavailable);
    }
    let db = state
        .get_world_model_pg_executor(&config)
        .await
        .map_err(|_| ApiError::Unavailable)?;
    let field = |k: &str| {
        args.get(k)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
    };
    if change {
        let action = field("action");
        if !matches!(action, "pin" | "unpin" | "archive" | "restore")
            || field("id").is_empty()
            || field("revision").len() != 64
        {
            return Err(ApiError::Validation("Invalid memory policy change".into()));
        }
        let params = [field("id"), field("revision"), action]
            .into_iter()
            .map(|s| PgValue::Text(s.to_owned()))
            .collect();
        let changed =
            crate::hindsight::rows(db.as_ref(), &scope, include_str!("policy.sql"), params)
                .await
                .map_err(|_| ApiError::Unavailable)?;
        if changed.is_empty() {
            return Err(ApiError::Conflict("Memory changed or unavailable".into()));
        }
        return Ok(json!({"updated":changed.len()}));
    }
    let page = args
        .get("page")
        .and_then(Value::as_i64)
        .unwrap_or(1)
        .clamp(1, 100000);
    let params = vec![
        PgValue::Text(field("filter").to_owned()),
        PgValue::Text(field("query").chars().take(200).collect()),
        PgValue::Int64((page - 1) * 25),
    ];
    let mut result =
        crate::hindsight::rows(db.as_ref(), &scope, include_str!("overview.sql"), params)
            .await
            .map_err(|_| ApiError::Unavailable)?;
    result
        .pop()
        .and_then(|mut row| row.remove("report"))
        .ok_or(ApiError::Unavailable)
}
