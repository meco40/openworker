//! Per-user motion clips, incremental CPU training and explicit promotion.

mod model;

#[cfg(test)]
mod tests;

use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::Extension;
use axum::http::{header, HeaderMap, StatusCode, Uri};
use axum::response::IntoResponse;
use axum::Json;
use betaclaw_core::master::feature_flags::is_master_system_persona_enabled;
use betaclaw_core::master::system_persona::ensure_master_persona;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use super::support::{bad_request, query_of, server_error, user_or_401, ApiError, Reply};
use super::Services;
use model::{Clip, Job, Motion, Scene, Split, Status};

const MAX_BODY: usize = 131_072;
const MAX_CLIPS: usize = 64;
const MAX_JOBS: usize = 32;

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Studio {
    revision: u64,
    clips: Vec<Clip>,
    jobs: Vec<Job>,
    active: Option<String>,
    history: Vec<Option<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    persona_id: String,
    revision: u64,
    command: Command,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Command {
    Add {
        scene: Scene,
        split: Split,
        rating: u8,
        frames: Vec<Motion>,
    },
    Rate {
        id: String,
        rating: u8,
    },
    Delete {
        id: String,
    },
    Start {
        id: String,
        gain: f64,
    },
    Step {
        id: String,
    },
    Cancel {
        id: String,
    },
    Approve {
        id: String,
    },
    Rollback {},
}

struct Scope {
    path: String,
    user: String,
    persona: String,
}

fn conflict(message: &str) -> ApiError {
    ApiError::new(StatusCode::CONFLICT, message)
}

fn missing() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "Eintrag nicht gefunden.")
}

fn storage_error<E>(_: E) -> ApiError {
    server_error("Trainingsdaten konnten nicht verarbeitet werden.")
}

async fn scope(
    services: &Services,
    headers: &HeaderMap,
    requested: &str,
) -> Result<Scope, ApiError> {
    let user = user_or_401(headers)?;
    if !is_master_system_persona_enabled(&services.env) {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "Master system persona is disabled.",
        ));
    }
    let persona = ensure_master_persona(Some(&user), &*services.personas.lock().await)
        .map_err(storage_error)?;
    if requested != persona.id {
        return Err(missing());
    }
    Ok(Scope {
        path: services.model_hub_db_path.clone(),
        user,
        persona: persona.id,
    })
}

fn parse_request(bytes: &[u8]) -> Result<Request, ApiError> {
    if bytes.len() > MAX_BODY {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Maximal 128 KiB pro Anfrage.",
        ));
    }
    let mut value: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|_| bad_request("Ungültiges JSON."))?;
    let fields = value
        .as_object_mut()
        .ok_or_else(|| bad_request("JSON-Objekt erwartet."))?;
    let persona_id = fields
        .remove("personaId")
        .and_then(|v| v.as_str().map(str::to_owned))
        .ok_or_else(|| bad_request("personaId fehlt."))?;
    let revision = fields
        .remove("revision")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| bad_request("revision fehlt."))?;
    let command =
        serde_json::from_value(value).map_err(|_| bad_request("Ungültiger Trainingsbefehl."))?;
    Ok(Request {
        persona_id,
        revision,
        command,
    })
}

fn open(path: &str) -> Result<Connection, ApiError> {
    let db = Connection::open(path).map_err(storage_error)?;
    db.busy_timeout(Duration::from_secs(3))
        .map_err(storage_error)?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS master_motion_training_v1 (
            user_id TEXT NOT NULL,
            persona_id TEXT NOT NULL,
            payload TEXT NOT NULL,
            PRIMARY KEY (user_id, persona_id)
        ) WITHOUT ROWID;",
    )
    .map_err(storage_error)?;
    Ok(db)
}

fn read(db: &Connection, scope: &Scope) -> Result<Studio, ApiError> {
    let payload: Option<String> = db
        .query_row(
            "SELECT payload FROM master_motion_training_v1
             WHERE user_id = ?1 AND persona_id = ?2",
            params![scope.user, scope.persona],
            |row| row.get(0),
        )
        .optional()
        .map_err(storage_error)?;
    match payload {
        Some(text) => serde_json::from_str(&text).map_err(storage_error),
        None => Ok(Studio::default()),
    }
}

fn save(db: &Connection, scope: &Scope, state: &Studio) -> Result<(), ApiError> {
    let payload = serde_json::to_string(state).map_err(storage_error)?;
    db.execute(
        "INSERT INTO master_motion_training_v1 (user_id, persona_id, payload)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(user_id, persona_id)
         DO UPDATE SET payload = excluded.payload",
        params![scope.user, scope.persona, payload],
    )
    .map_err(storage_error)?;
    Ok(())
}

impl Studio {
    fn running(&self) -> bool {
        self.jobs.iter().any(|job| job.status == Status::Running)
    }

    fn protected(&self, id: &str) -> bool {
        self.active.as_deref() == Some(id) || self.history.iter().flatten().any(|old| old == id)
    }

    fn job_mut(&mut self, id: &str) -> Result<&mut Job, ApiError> {
        self.jobs
            .iter_mut()
            .find(|job| job.id == id)
            .ok_or_else(missing)
    }

    fn apply(&mut self, revision: u64, command: Command) -> Result<bool, ApiError> {
        if let Command::Start { id, gain } = &command {
            if let Some(job) = self.jobs.iter().find(|job| job.id == *id) {
                if job.gain != *gain {
                    return Err(conflict("Job-ID bereits mit anderen Parametern vergeben."));
                }
                return Ok(false);
            }
        }
        if revision != self.revision {
            return Err(conflict("Stand veraltet. Bitte neu laden."));
        }
        if self.running() && !matches!(&command, Command::Step { .. } | Command::Cancel { .. }) {
            return Err(conflict("Laufenden Job zuerst abschließen oder abbrechen."));
        }

        match command {
            Command::Add {
                scene,
                split,
                rating,
                frames,
            } => {
                if self.clips.len() >= MAX_CLIPS {
                    return Err(conflict(
                        "Maximal 64 Clips. Bitte zuerst einen Clip löschen.",
                    ));
                }
                if !(1..=5).contains(&rating)
                    || !(2..=120).contains(&frames.len())
                    || !frames.iter().all(Motion::valid)
                {
                    return Err(bad_request("Ungültige Bewertung oder Bewegungssequenz."));
                }
                if self.clips.iter().any(|clip| clip.frames == frames) {
                    return Err(conflict("Diese Sequenz ist bereits gespeichert."));
                }
                self.clips.push(Clip {
                    id: Uuid::new_v4().to_string(),
                    scene,
                    split,
                    rating,
                    frames,
                });
            }
            Command::Rate { id, rating } => {
                if !(1..=5).contains(&rating) {
                    return Err(bad_request("Bewertung muss zwischen 1 und 5 liegen."));
                }
                let clip = self
                    .clips
                    .iter_mut()
                    .find(|clip| clip.id == id)
                    .ok_or_else(missing)?;
                if clip.rating == rating {
                    return Ok(false);
                }
                clip.rating = rating;
            }
            Command::Delete { id } => {
                if !self.clips.iter().any(|clip| clip.id == id) {
                    return Err(missing());
                }
                if self
                    .jobs
                    .iter()
                    .any(|job| self.protected(&job.id) && job.contains(&id))
                {
                    return Err(conflict(
                        "Der Clip gehört zu einer Freigabe. Bitte zuerst zurückrollen.",
                    ));
                }
                self.clips.retain(|clip| clip.id != id);
                self.jobs.retain(|job| !job.contains(&id));
            }
            Command::Start { id, gain } => {
                if Uuid::parse_str(&id).is_err() || !(0.25..=1.5).contains(&gain) {
                    return Err(bad_request("Ungültige Job-ID oder Intensität."));
                }
                if self.jobs.len() >= MAX_JOBS {
                    let removable = self
                        .jobs
                        .iter()
                        .position(|job| !self.protected(&job.id))
                        .ok_or_else(|| conflict("Bitte zuerst eine Freigabe zurückrollen."))?;
                    self.jobs.remove(removable);
                }
                let baseline = self
                    .jobs
                    .iter()
                    .find(|job| Some(&job.id) == self.active.as_ref());
                let job = Job::new(id, gain, &self.clips, baseline).map_err(bad_request)?;
                self.jobs.push(job);
            }
            Command::Step { id } => {
                let clips = &self.clips;
                let job = self
                    .jobs
                    .iter_mut()
                    .find(|job| job.id == id)
                    .ok_or_else(missing)?;
                if job.status != Status::Running {
                    return Ok(false);
                }
                job.step(clips).map_err(storage_error)?;
            }
            Command::Cancel { id } => {
                let job = self.job_mut(&id)?;
                if job.status == Status::Cancelled {
                    return Ok(false);
                }
                if job.status != Status::Running {
                    return Err(conflict("Der Job ist bereits abgeschlossen."));
                }
                job.status = Status::Cancelled;
            }
            Command::Approve { id } => {
                if self.active.as_ref() == Some(&id) {
                    return Ok(false);
                }
                let job = self
                    .jobs
                    .iter()
                    .find(|job| job.id == id)
                    .ok_or_else(missing)?;
                if job.status != Status::Ready {
                    return Err(conflict("Nur fertige Jobs können freigegeben werden."));
                }
                if job.baseline_id != self.active {
                    return Err(conflict(
                        "Die Referenz hat sich geändert. Bitte erneut trainieren.",
                    ));
                }
                if !job.matches(&self.clips) {
                    return Err(conflict(
                        "Die Trainingsdaten haben sich geändert. Bitte erneut trainieren.",
                    ));
                }
                self.history.push(self.active.take());
                self.active = Some(id);
            }
            Command::Rollback {} => {
                self.active = self
                    .history
                    .pop()
                    .ok_or_else(|| conflict("Keine frühere Freigabe vorhanden."))?;
            }
        }

        self.revision = self
            .revision
            .checked_add(1)
            .ok_or_else(|| server_error("Revisionsgrenze erreicht."))?;
        Ok(true)
    }
}

fn execute(scope: Scope, request: Option<Request>) -> Result<serde_json::Value, ApiError> {
    let mut db = open(&scope.path)?;
    let state = if let Some(request) = request {
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(storage_error)?;
        let mut state = read(&tx, &scope)?;
        if state.apply(request.revision, request.command)? {
            save(&tx, &scope, &state)?;
        }
        tx.commit().map_err(storage_error)?;
        state
    } else {
        read(&db, &scope)?
    };
    Ok(json!({
        "ok": true,
        "personaId": scope.persona,
        "state": state,
    }))
}

async fn respond(scope: Scope, request: Option<Request>) -> Reply {
    let result = tokio::task::spawn_blocking(move || execute(scope, request))
        .await
        .map_err(storage_error)??;
    Ok(([(header::CACHE_CONTROL, "private, no-store")], Json(result)).into_response())
}

pub(super) async fn get(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    uri: Uri,
) -> Reply {
    user_or_401(&headers)?;
    let query = query_of(&uri);
    let persona = query
        .get("personaId")
        .ok_or_else(|| bad_request("personaId fehlt."))?;
    let scope = scope(&services, &headers, &persona).await?;
    respond(scope, None).await
}

pub(super) async fn post(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    body: Bytes,
) -> Reply {
    user_or_401(&headers)?;
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .map(str::trim);
    if !content_type.is_some_and(|value| value.eq_ignore_ascii_case("application/json")) {
        return Err(ApiError::new(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "application/json erforderlich.",
        ));
    }
    let request = parse_request(&body)?;
    let scope = scope(&services, &headers, &request.persona_id).await?;
    respond(scope, Some(request)).await
}
