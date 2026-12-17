use super::*;
use crate::families::master::test_support::{Harness, OWNER};
use axum::http::Method;

const PATH: &str = "/api/master/training";

fn motion(smile: f64) -> Motion {
    Motion {
        yaw: 0.0,
        pitch: 0.0,
        jaw: 0.0,
        blink: 0.0,
        smile,
    }
}

fn add(state: &mut Studio, smile: f64, split: Split, rating: u8) {
    state
        .apply(
            state.revision,
            Command::Add {
                scene: Scene::Listen,
                split,
                rating,
                frames: vec![motion(0.0), motion(smile)],
            },
        )
        .unwrap();
}

fn dataset(test_rating: u8) -> Studio {
    let mut state = Studio::default();
    add(&mut state, 0.1, Split::Train, 1);
    add(&mut state, 0.5, Split::Train, 3);
    add(&mut state, 0.9, Split::Train, 5);
    add(&mut state, 0.8, Split::Test, test_rating);
    state
}

fn start(state: &mut Studio) -> String {
    let id = Uuid::new_v4().to_string();
    state
        .apply(
            state.revision,
            Command::Start {
                id: id.clone(),
                gain: 1.0,
            },
        )
        .unwrap();
    id
}

fn finish(state: &mut Studio, id: &str) {
    for _ in 0..40 {
        state
            .apply(state.revision, Command::Step { id: id.to_owned() })
            .unwrap();
    }
}

#[test]
fn learns_from_training_labels_only() {
    let mut a = dataset(5);
    let mut b = dataset(1);
    let first = start(&mut a);
    let second = start(&mut b);
    finish(&mut a, &first);
    finish(&mut b, &second);

    let a_job = &a.jobs[0];
    let b_job = &b.jobs[0];
    assert_eq!(a_job.status, Status::Ready);
    let first_model = json!(a_job);
    let second_model = json!(b_job);
    assert_eq!(first_model["modelVersion"], "motion-mlp-v1");
    assert!(first_model["network"].is_object());
    assert_eq!(first_model["network"], second_model["network"]);
    assert_ne!(a_job.test_mae, b_job.test_mae);
    assert!(a_job.test_mae.unwrap() < a_job.baseline_mae.unwrap());
    let samples = first_model["samples"].as_array().unwrap();
    assert!(samples[2]["score"].as_f64().unwrap() > samples[0]["score"].as_f64().unwrap());
    assert!(samples[3].get("score").is_none());
    for (index, sample) in samples.iter().take(3).enumerate() {
        assert_eq!(sample["score"], second_model["samples"][index]["score"]);
    }
    assert!(a.active.is_none());
}

#[test]
fn opposite_feedback_reverses_gesture_ranking() {
    let mut positive = dataset(5);
    let mut negative = dataset(5);
    negative.clips[0].rating = 5;
    negative.clips[2].rating = 1;

    let first = start(&mut positive);
    let second = start(&mut negative);
    finish(&mut positive, &first);
    finish(&mut negative, &second);

    let a = json!(&positive.jobs[0]);
    let b = json!(&negative.jobs[0]);
    let score =
        |job: &serde_json::Value, index: usize| job["samples"][index]["score"].as_f64().unwrap();

    assert!(score(&a, 2) > score(&a, 0));
    assert!(score(&b, 0) > score(&b, 2));
    assert_ne!(a["network"], b["network"]);
    assert!(positive.active.is_none());
    assert!(negative.active.is_none());
}

#[test]
fn holdout_is_evaluated_only_after_training_finishes() {
    let mut state = dataset(5);
    let id = start(&mut state);
    for _ in 0..39 {
        state
            .apply(state.revision, Command::Step { id: id.clone() })
            .unwrap();
    }

    let running = json!(&state.jobs[0]);
    assert_eq!(running["status"], "running");
    assert!(running["testMae"].is_null());
    assert!(running["baselineMae"].is_null());
    assert!(running["samples"]
        .as_array()
        .unwrap()
        .iter()
        .all(|sample| sample.get("score").is_none()));

    state.apply(state.revision, Command::Step { id }).unwrap();
    let ready = json!(&state.jobs[0]);
    assert_eq!(ready["status"], "ready");
    assert_eq!(ready["baselineMae"], 2.0);
    assert!(ready["testMae"].as_f64().unwrap().is_finite());
    assert!(ready["samples"][3].get("score").is_none());
    assert!(state.active.is_none());
}

#[test]
fn persisted_neural_job_resumes_with_equivalent_predictions() {
    let db = open(":memory:").unwrap();
    let scope = Scope {
        path: String::new(),
        user: "one".into(),
        persona: "p1".into(),
    };
    let mut state = dataset(5);
    let id = start(&mut state);
    for _ in 0..13 {
        state
            .apply(state.revision, Command::Step { id: id.clone() })
            .unwrap();
    }
    save(&db, &scope, &state).unwrap();
    let mut restored = read(&db, &scope).unwrap();
    assert_eq!(restored.jobs[0].progress, 13);

    finish(&mut state, &id);
    finish(&mut restored, &id);
    let expected = json!(&state.jobs[0]);
    let actual = json!(&restored.jobs[0]);
    assert_eq!(actual["status"], "ready");
    assert_eq!(actual["progress"], 40);
    for index in 0..3 {
        let a = expected["samples"][index]["score"].as_f64().unwrap();
        let b = actual["samples"][index]["score"].as_f64().unwrap();
        assert!((a - b).abs() < 1e-10);
    }
    assert!((state.jobs[0].test_mae.unwrap() - restored.jobs[0].test_mae.unwrap()).abs() < 1e-10);
}

#[test]
fn legacy_ridge_job_resumes_and_remains_a_valid_baseline() {
    let mut state = dataset(5);
    let first = start(&mut state);
    let mut legacy = json!(&state.jobs[0]);
    legacy["modelVersion"] = json!("motion-ridge-v1");
    let fields = legacy.as_object_mut().unwrap();
    fields.remove("network");
    fields.remove("baselineNetwork");
    state.jobs[0] = serde_json::from_value(legacy).unwrap();

    finish(&mut state, &first);
    assert_eq!(state.jobs[0].status, Status::Ready);
    assert!(state.jobs[0].weights[10] > 0.0);
    let reference = state.jobs[0].test_mae.unwrap();
    state
        .apply(state.revision, Command::Approve { id: first.clone() })
        .unwrap();

    let second = start(&mut state);
    finish(&mut state, &second);
    assert_eq!(state.jobs[1].baseline_mae, Some(reference));
    assert_eq!(json!(&state.jobs[1])["modelVersion"], "motion-mlp-v1");
    state
        .apply(state.revision, Command::Approve { id: second })
        .unwrap();
    state.apply(state.revision, Command::Rollback {}).unwrap();
    assert_eq!(state.active.as_ref(), Some(&first));
}

#[test]
fn incomplete_neural_job_cannot_silently_resume_as_ridge() {
    let mut state = dataset(5);
    let id = start(&mut state);
    let mut broken = json!(&state.jobs[0]);
    broken.as_object_mut().unwrap().remove("network");
    state.jobs[0] = serde_json::from_value(broken).unwrap();

    assert!(state.apply(state.revision, Command::Step { id }).is_err());
    assert_eq!(state.jobs[0].progress, 0);
    assert!(state.active.is_none());
}

#[test]
fn duplicate_start_and_stale_step_do_not_repeat_work() {
    let mut state = dataset(5);
    let revision = state.revision;
    let id = start(&mut state);
    assert!(!state
        .apply(
            revision,
            Command::Start {
                id: id.clone(),
                gain: 1.0,
            },
        )
        .unwrap());
    assert_eq!(state.jobs.len(), 1);
    let revision = state.revision;
    state
        .apply(revision, Command::Step { id: id.clone() })
        .unwrap();
    assert!(state.apply(revision, Command::Step { id }).is_err());
    assert_eq!(state.jobs[0].progress, 1);
}

#[test]
fn cancellation_stops_learning_and_prevents_approval() {
    let mut state = dataset(5);
    let id = start(&mut state);
    state
        .apply(state.revision, Command::Step { id: id.clone() })
        .unwrap();
    let network = json!(&state.jobs[0])["network"].clone();
    assert!(network.is_object());
    state
        .apply(state.revision, Command::Cancel { id: id.clone() })
        .unwrap();
    assert!(!state
        .apply(state.revision, Command::Step { id: id.clone() })
        .unwrap());
    assert_eq!(network, json!(&state.jobs[0])["network"]);
    assert_eq!(state.jobs[0].status, Status::Cancelled);
    assert!(state
        .apply(state.revision, Command::Approve { id })
        .is_err());
    assert!(state.active.is_none());
}

#[test]
fn approval_and_rollback_preserve_previous_profile() {
    let mut state = dataset(5);
    let first = start(&mut state);
    finish(&mut state, &first);
    let original = json!(&state.jobs[0])["network"].clone();
    state
        .apply(state.revision, Command::Approve { id: first.clone() })
        .unwrap();
    let second = start(&mut state);
    finish(&mut state, &second);
    assert_eq!(json!(&state.jobs[1])["baselineNetwork"], original);
    assert_eq!(state.jobs[1].baseline_mae, state.jobs[0].test_mae);
    assert_eq!(state.active.as_ref(), Some(&first));
    state
        .apply(state.revision, Command::Approve { id: second.clone() })
        .unwrap();
    assert_eq!(state.active.as_ref(), Some(&second));
    state.apply(state.revision, Command::Rollback {}).unwrap();
    assert_eq!(state.active.as_ref(), Some(&first));
    assert_eq!(json!(&state.jobs[0])["network"], original);
    state.apply(state.revision, Command::Rollback {}).unwrap();
    assert!(state.active.is_none());
    assert!(state.apply(state.revision, Command::Rollback {}).is_err());
}

#[test]
fn changing_feedback_invalidates_candidate_but_not_active_model() {
    let mut state = dataset(5);
    let first = start(&mut state);
    finish(&mut state, &first);
    state
        .apply(state.revision, Command::Approve { id: first.clone() })
        .unwrap();
    let second = start(&mut state);
    finish(&mut state, &second);
    let clip = state.clips[0].id.clone();
    state
        .apply(
            state.revision,
            Command::Rate {
                id: clip.clone(),
                rating: 2,
            },
        )
        .unwrap();
    assert!(state
        .apply(state.revision, Command::Approve { id: second })
        .is_err());
    assert_eq!(state.active.as_ref(), Some(&first));
    assert!(state
        .apply(state.revision, Command::Delete { id: clip.clone() })
        .is_err());
    state.apply(state.revision, Command::Rollback {}).unwrap();
    state
        .apply(state.revision, Command::Delete { id: clip })
        .unwrap();
    assert!(state.jobs.is_empty());
    assert_eq!(state.clips.len(), 3);
}

#[test]
fn rejects_duplicate_sequences_limits_and_invalid_fields() {
    let mut state = dataset(5);
    for frames in [
        vec![motion(0.0), motion(0.1)],
        vec![motion(0.0), motion(1.01)],
        vec![motion(0.0)],
        vec![motion(0.0); 121],
    ] {
        assert!(state
            .apply(
                state.revision,
                Command::Add {
                    scene: Scene::Laugh,
                    split: Split::Test,
                    rating: 5,
                    frames,
                },
            )
            .is_err());
    }

    assert!(parse_request(
        br#"{"personaId":"p","revision":0,"action":"rollback","userId":"foreign"}"#
    )
    .is_err());
    assert!(parse_request(&vec![b' '; MAX_BODY + 1]).is_err());
    assert!(parse_request(
        br#"{"personaId":"p","revision":0,"action":"start","id":"job","gain":1}"#
    )
    .is_ok());

    let mut incomplete = Studio::default();
    add(&mut incomplete, 0.1, Split::Train, 1);
    add(&mut incomplete, 0.2, Split::Train, 2);
    add(&mut incomplete, 0.3, Split::Train, 3);
    assert!(incomplete
        .apply(
            incomplete.revision,
            Command::Start {
                id: Uuid::new_v4().to_string(),
                gain: 1.0,
            },
        )
        .is_err());
}

#[test]
fn persisted_state_is_scoped_by_both_user_and_persona() {
    let db = open(":memory:").unwrap();
    let mut scope = Scope {
        path: String::new(),
        user: "one".into(),
        persona: "p1".into(),
    };
    let mut state = dataset(5);
    let id = start(&mut state);
    state.apply(state.revision, Command::Step { id }).unwrap();
    save(&db, &scope, &state).unwrap();
    let loaded = read(&db, &scope).unwrap();
    assert_eq!(loaded.jobs[0].progress, 1);
    assert_eq!(loaded.clips.len(), 4);
    scope.user = "two".into();
    assert!(read(&db, &scope).unwrap().clips.is_empty());
    scope.user = "one".into();
    scope.persona = "p2".into();
    assert!(read(&db, &scope).unwrap().clips.is_empty());
}

#[tokio::test]
async fn route_requires_auth_and_rejects_foreign_personas() {
    let h = Harness::new();
    assert_eq!(
        h.send(Method::GET, PATH, None, None).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (_, own) = h
        .send(Method::GET, "/api/master/conversations", Some(OWNER), None)
        .await;
    let persona = own["personaId"].as_str().unwrap();
    let path = format!("{PATH}?personaId={persona}");
    let (status, data) = h.send(Method::GET, &path, Some(OWNER), None).await;
    assert_eq!(status, StatusCode::OK, "{data}");
    assert_eq!(data["state"]["revision"], 0);
    assert_eq!(
        h.send(Method::GET, &path, Some("second"), None).await.0,
        StatusCode::NOT_FOUND
    );
    let body = json!({
        "personaId": persona,
        "revision": 0,
        "action": "add",
        "scene": "listen",
        "split": "train",
        "rating": 4,
        "frames": [motion(0.0), motion(0.4)]
    })
    .to_string();
    assert_eq!(
        h.send(Method::POST, PATH, Some("second"), Some(&body))
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    let (status, saved) = h.send(Method::POST, PATH, Some(OWNER), Some(&body)).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["state"]["revision"], 1);
    assert_eq!(
        h.send(Method::POST, PATH, Some(OWNER), Some(&body)).await.0,
        StatusCode::CONFLICT
    );
    let (_, loaded) = h.send(Method::GET, &path, Some(OWNER), None).await;
    assert_eq!(loaded["state"]["clips"], saved["state"]["clips"]);
}

#[tokio::test]
async fn disabled_persona_blocks_training() {
    let h =
        Harness::with_env([("MASTER_SYSTEM_PERSONA_ENABLED".to_string(), "0".to_string())].into());
    assert_eq!(
        h.send(
            Method::GET,
            "/api/master/training?personaId=p",
            Some(OWNER),
            None,
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
}
