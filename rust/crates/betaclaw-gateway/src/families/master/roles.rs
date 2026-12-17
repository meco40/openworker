//! Per-user, per-persona and per-profile Master model routing.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::Extension;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use betaclaw_core::master::execution::runtime::execution_plan::{
    MasterModelContext, MasterModelRole,
};
use betaclaw_core::master::feature_flags::is_master_system_persona_enabled;
use betaclaw_core::master::live_events::MasterInvalidationResource::Settings;
use betaclaw_core::master::runtime_persona::{
    get_master_runtime_persona_config, MasterRuntimePersonaInput,
};
use betaclaw_core::model_hub::repository::ModelHubRepository;
use betaclaw_core::model_hub::sqlite::SqliteModelHubRepository;
use betaclaw_core::model_hub::types::{PipelineModelEntry, PipelineStatus};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::support::{bad_request, publish, server_error, user_or_401, ApiError, Reply};
use super::Services;

const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS master_model_roles (
        user_id TEXT NOT NULL,
        persona_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        planning TEXT NOT NULL DEFAULT 'inherit',
        code TEXT NOT NULL DEFAULT 'inherit',
        subagent TEXT NOT NULL DEFAULT 'inherit',
        PRIMARY KEY (user_id, persona_id, profile_id)
    ) WITHOUT ROWID;
";

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Roles {
    planning: String,
    code: String,
    subagent: String,
}

impl Default for Roles {
    fn default() -> Self {
        Self {
            planning: "inherit".into(),
            code: "inherit".into(),
            subagent: "inherit".into(),
        }
    }
}

impl Roles {
    fn choice(&self, role: MasterModelRole) -> &str {
        match role {
            MasterModelRole::Planning => &self.planning,
            MasterModelRole::Code => &self.code,
            MasterModelRole::Subagent => &self.subagent,
        }
    }

    fn validate(&self, entries: &[PipelineModelEntry]) -> Result<(), ApiError> {
        for choice in [&self.planning, &self.code, &self.subagent] {
            if !matches!(choice.as_str(), "inherit" | "auto") && !active_fixed(choice, entries) {
                return Err(bad_request(
                    "Die Modellwahl ist ungültig oder der feste Eintrag ist nicht mehr aktiv.",
                ));
            }
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Update {
    profile_id: String,
    roles: Roles,
}

#[derive(Clone, Copy)]
struct Scope<'a> {
    user: &'a str,
    persona: &'a str,
    profile: &'a str,
}

fn open(path: &str) -> rusqlite::Result<Connection> {
    let db = Connection::open(path)?;
    db.execute_batch(SCHEMA)?;
    Ok(db)
}

fn load(db: &Connection, scope: Scope<'_>) -> rusqlite::Result<Roles> {
    db.query_row(
        "SELECT planning, code, subagent
         FROM master_model_roles
         WHERE user_id = ?1 AND persona_id = ?2 AND profile_id = ?3",
        params![scope.user, scope.persona, scope.profile],
        |row| {
            Ok(Roles {
                planning: row.get(0)?,
                code: row.get(1)?,
                subagent: row.get(2)?,
            })
        },
    )
    .optional()
    .map(Option::unwrap_or_default)
}

fn save(db: &Connection, scope: Scope<'_>, roles: &Roles) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO master_model_roles
            (user_id, persona_id, profile_id, planning, code, subagent)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(user_id, persona_id, profile_id) DO UPDATE SET
            planning = excluded.planning,
            code = excluded.code,
            subagent = excluded.subagent",
        params![
            scope.user,
            scope.persona,
            scope.profile,
            roles.planning,
            roles.code,
            roles.subagent,
        ],
    )?;
    Ok(())
}

fn active_entries(
    repository: &SqliteModelHubRepository,
    profile: &str,
) -> Result<Vec<PipelineModelEntry>, String> {
    Ok(repository
        .list_pipeline_models(profile)
        .map_err(|error| error.to_string())?
        .into_iter()
        .filter(|entry| entry.profile_id == profile && entry.status == PipelineStatus::Active)
        .collect())
}

fn active_fixed(choice: &str, entries: &[PipelineModelEntry]) -> bool {
    let Some(id) = choice.strip_prefix("fixed:") else {
        return false;
    };
    !id.is_empty()
        && !id.chars().any(char::is_whitespace)
        && entries
            .iter()
            .filter(|entry| entry.id == id)
            .take(2)
            .count()
            == 1
}

pub(super) fn research_enabled(path: &str, user: &str, persona: &str, profile: &str) -> bool {
    open(path)
        .and_then(|db| {
            load(
                &db,
                Scope {
                    user,
                    persona,
                    profile,
                },
            )
        })
        .is_ok_and(|settings| settings.subagent != "inherit")
}

/// Only a validated internal context can trigger a role-store lookup.
pub(super) fn resolve(
    path: &str,
    repository: &SqliteModelHubRepository,
    profile: &str,
    context: &MasterModelContext,
    inherited: Option<&str>,
) -> Result<Option<String>, String> {
    let (user, persona, role) = context
        .scope(profile)
        .ok_or_else(|| "Invalid Master model context.".to_owned())?;

    let scope = Scope {
        user,
        persona,
        profile,
    };
    let db = open(path).map_err(|error| error.to_string())?;
    let roles = load(&db, scope).map_err(|error| error.to_string())?;

    match roles.choice(role) {
        "inherit" => Ok(inherited.map(str::to_owned)),
        "auto" => Ok(None),
        choice => {
            let entries = active_entries(repository, profile)?;
            if !active_fixed(choice, &entries) {
                return Err("Fixed Master model entry is unavailable.".into());
            }
            Ok(Some(choice.to_owned()))
        }
    }
}

pub(super) async fn get(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
) -> Reply {
    handle(&services, &headers, None).await
}

pub(super) async fn put(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    body: Bytes,
) -> Reply {
    handle(&services, &headers, Some(&body)).await
}

async fn handle(services: &Services, headers: &HeaderMap, body: Option<&[u8]>) -> Reply {
    let user = user_or_401(headers)?;
    if !is_master_system_persona_enabled(&services.env) {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "Master system persona is disabled.",
        ));
    }

    let update = body
        .map(serde_json::from_slice::<Update>)
        .transpose()
        .map_err(|_| bad_request("Ungültige Modellvorgaben."))?;

    let repos = services.repos().await;
    let runtime = get_master_runtime_persona_config(
        &MasterRuntimePersonaInput {
            user_id: user.clone(),
            persona_id: None,
        },
        &repos.personas,
        &services.env,
    )
    .map_err(server_error)?;

    if runtime.user_id != user {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "Zugriff verweigert."));
    }

    let scope = Scope {
        user: &runtime.user_id,
        persona: &runtime.persona_id,
        profile: &runtime.model_hub_profile_id,
    };

    if update
        .as_ref()
        .is_some_and(|input| input.profile_id != scope.profile)
    {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "Das Modellprofil wurde geändert. Bitte neu laden.",
        ));
    }

    let path = &services.model_hub_db_path;
    let repository = SqliteModelHubRepository::open(path).map_err(server_error)?;
    let entries = active_entries(&repository, scope.profile).map_err(server_error)?;

    let roles = match update {
        Some(input) => {
            input.roles.validate(&entries)?;
            let workspace = repos.main_scope(&user)?;
            let db = open(path).map_err(server_error)?;
            save(&db, scope, &input.roles).map_err(server_error)?;
            publish(services, &workspace, vec![Settings], None);
            input.roles
        }
        None => {
            let db = open(path).map_err(server_error)?;
            load(&db, scope).map_err(server_error)?
        }
    };

    let catalog: Vec<_> = entries
        .iter()
        .filter(|entry| {
            !entry.id.is_empty()
                && !entry.id.chars().any(char::is_whitespace)
                && entries.iter().filter(|other| other.id == entry.id).count() == 1
        })
        .map(|entry| {
            json!({
                "entryId": entry.id,
                "modelName": entry.model_name,
                "providerId": entry.provider_id,
                "accountId": entry.account_id,
            })
        })
        .collect();

    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(json!({
            "ok": true,
            "profileId": scope.profile,
            "preferredModelId": runtime.preferred_model_id,
            "roles": roles,
            "entries": catalog,
        })),
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::families::master::test_support::{Harness, OWNER};
    use axum::http::Method;
    use betaclaw_core::model_hub::types::CreatePipelineModelInput;

    const PATH: &str = "/api/master/model-roles";

    fn add_entry(
        repo: &SqliteModelHubRepository,
        profile: &str,
        account: &str,
        priority: i64,
    ) -> String {
        repo.add_pipeline_model(CreatePipelineModelInput {
            profile_id: profile.into(),
            provider_id: "openrouter".into(),
            account_id: account.into(),
            model_name: "shared".into(),
            reasoning_effort: None,
            priority: priority as _,
        })
        .unwrap();
        repo.list_pipeline_models(profile)
            .unwrap()
            .into_iter()
            .find(|entry| entry.account_id == account)
            .unwrap()
            .id
    }

    #[test]
    fn storage_is_isolated_by_all_three_dimensions() {
        let db = open(":memory:").unwrap();
        let scope = Scope {
            user: "u1",
            persona: "a",
            profile: "p1",
        };
        let roles = Roles {
            planning: "auto".into(),
            code: "fixed:code".into(),
            subagent: "fixed:agent".into(),
        };
        save(&db, scope, &roles).unwrap();
        assert_eq!(load(&db, scope).unwrap(), roles);

        for other in [
            Scope {
                user: "u2",
                ..scope
            },
            Scope {
                persona: "b",
                ..scope
            },
            Scope {
                profile: "p2",
                ..scope
            },
        ] {
            assert_eq!(load(&db, other).unwrap(), Roles::default());
        }

        save(&db, scope, &Roles::default()).unwrap();
        assert_eq!(load(&db, scope).unwrap(), Roles::default());
    }

    #[tokio::test]
    async fn authentication_and_rollout_are_required_before_parsing() {
        let h = Harness::new();
        let disabled =
            Harness::with_env([("MASTER_SYSTEM_PERSONA_ENABLED".into(), "0".into())].into());

        for method in [Method::GET, Method::PUT] {
            assert_eq!(
                h.send(method.clone(), PATH, None, Some("invalid")).await.0,
                StatusCode::UNAUTHORIZED
            );
            assert_eq!(
                disabled
                    .send(method, PATH, Some(OWNER), Some("invalid"))
                    .await
                    .0,
                StatusCode::NOT_FOUND
            );
        }
    }

    #[tokio::test]
    async fn roles_round_trip_and_reject_invalid_updates_atomically() {
        let h = Harness::new();
        let repo = SqliteModelHubRepository::open(&h.services.model_hub_db_path).unwrap();
        let first = add_entry(&repo, "p1", "first", 1);
        let second = add_entry(&repo, "p1", "second", 2);
        let foreign = add_entry(&repo, "p2", "foreign", 1);

        let (status, before) = h.send(Method::GET, PATH, Some(OWNER), None).await;
        assert_eq!(status, StatusCode::OK, "{before}");
        assert_eq!(before["profileId"], "p1");
        assert_eq!(before["roles"], json!(Roles::default()));
        assert_eq!(before["entries"].as_array().unwrap().len(), 2);

        let input = json!({
            "profileId": "p1",
            "roles": {
                "planning": format!("fixed:{first}"),
                "code": "auto",
                "subagent": format!("fixed:{second}"),
            }
        });
        let (status, stored) = h
            .send(Method::PUT, PATH, Some(OWNER), Some(&input.to_string()))
            .await;
        assert_eq!(status, StatusCode::OK, "{stored}");
        assert_eq!(stored["roles"], input["roles"]);

        let (_, other) = h.send(Method::GET, PATH, Some("second-user"), None).await;
        assert_eq!(other["roles"], json!(Roles::default()));

        for invalid in [
            "shared".to_owned(),
            "fixed:".to_owned(),
            "fixed:bad id".to_owned(),
            "fixed:missing".to_owned(),
            format!("fixed:{foreign}"),
            "automatic".to_owned(),
        ] {
            let mut change = input.clone();
            change["roles"]["planning"] = json!("auto");
            change["roles"]["code"] = json!(invalid);
            let (status, _) = h
                .send(Method::PUT, PATH, Some(OWNER), Some(&change.to_string()))
                .await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
        }

        let mut forged = input.clone();
        forged["userId"] = json!("second-user");
        assert_eq!(
            h.send(Method::PUT, PATH, Some(OWNER), Some(&forged.to_string()))
                .await
                .0,
            StatusCode::BAD_REQUEST
        );

        let mut stale = input.clone();
        stale["profileId"] = json!("p2");
        assert_eq!(
            h.send(Method::PUT, PATH, Some(OWNER), Some(&stale.to_string()))
                .await
                .0,
            StatusCode::CONFLICT
        );

        repo.update_pipeline_model_status(&first, PipelineStatus::Offline)
            .unwrap();
        assert_eq!(
            h.send(Method::PUT, PATH, Some(OWNER), Some(&input.to_string()))
                .await
                .0,
            StatusCode::BAD_REQUEST
        );

        let (_, after) = h.send(Method::GET, PATH, Some(OWNER), None).await;
        assert_eq!(after["roles"], input["roles"]);
        assert_eq!(after["entries"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn dispatch_resolves_roles_and_revalidates_fixed_entries() {
        let h = Harness::new();
        let path = &h.services.model_hub_db_path;
        let repo = SqliteModelHubRepository::open(path).unwrap();
        let id = add_entry(&repo, "p1", "account", 1);
        let runtime = get_master_runtime_persona_config(
            &MasterRuntimePersonaInput {
                user_id: OWNER.into(),
                persona_id: None,
            },
            &*h.services.personas.lock().await,
            &h.services.env,
        )
        .unwrap();

        let scope = Scope {
            user: &runtime.user_id,
            persona: &runtime.persona_id,
            profile: &runtime.model_hub_profile_id,
        };
        let db = open(path).unwrap();
        let selection = |role| {
            let context = MasterModelContext::from_runtime(&runtime, role);
            resolve(path, &repo, scope.profile, &context, Some("legacy"))
        };

        assert_eq!(
            selection(MasterModelRole::Planning).unwrap().as_deref(),
            Some("legacy")
        );

        let fixed = format!("fixed:{id}");
        save(
            &db,
            scope,
            &Roles {
                planning: fixed.clone(),
                code: "auto".into(),
                subagent: "inherit".into(),
            },
        )
        .unwrap();

        assert_eq!(selection(MasterModelRole::Planning).unwrap(), Some(fixed));
        assert_eq!(selection(MasterModelRole::Code).unwrap(), None);
        assert_eq!(
            selection(MasterModelRole::Subagent).unwrap().as_deref(),
            Some("legacy")
        );

        repo.update_pipeline_model_status(&id, PipelineStatus::RateLimited)
            .unwrap();
        assert!(selection(MasterModelRole::Planning).is_err());
        assert_eq!(selection(MasterModelRole::Code).unwrap(), None);
    }
}
