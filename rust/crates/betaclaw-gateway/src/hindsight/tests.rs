use super::*;
use betaclaw_core::world_model::driver::{PgPoolSettings, SqlxPgExecutor};

#[test]
fn idle_backoff_resets_on_work_or_disconnect() {
    let mut delay = Duration::ZERO;
    for seconds in [5, 10, 20, 30, 30] {
        delay = poll_delay(false, true, delay);
        assert_eq!(delay, Duration::from_secs(seconds));
    }
    assert_eq!(poll_delay(false, false, delay), Duration::from_secs(5));
    assert_eq!(poll_delay(true, true, delay), Duration::from_millis(150));
}

#[tokio::test]
#[ignore = "Uses disposable PostgreSQL on the isolated smoke port"]
async fn notification_and_scoped_claim() {
    let url = "postgresql://world_model_worker@127.0.0.1:55394/postgres";
    let db = SqlxPgExecutor::connect(&PgPoolSettings {
        database_url: url.into(),
        pool_max: 2,
        pool_idle_timeout_ms: 10000,
    })
    .await
    .unwrap();
    let (wake, mut changes) = tokio::sync::watch::channel(false);
    let mut tasks = tokio::task::JoinSet::new();
    tasks.spawn(betaclaw_core::world_model::driver::watch_hindsight_changes(
        url.into(),
        wake,
    ));
    tokio::time::timeout(Duration::from_secs(5), changes.changed())
        .await
        .unwrap()
        .unwrap();
    assert!(*changes.borrow());
    let s = scope("fixture", &uuid::Uuid::new_v4().to_string(), "");
    rows(&db,&s,"INSERT INTO world_model_memory_items (user_id,persona_id,workspace_id,memory_type,content) VALUES ($1,$2,$3,'fact','Test')",vec![]).await.unwrap();
    let started = tokio::time::Instant::now();
    tokio::time::timeout(Duration::from_secs(2), changes.changed())
        .await
        .unwrap()
        .unwrap();
    assert!(*changes.borrow());
    eprintln!("commit response to wake: {:?}", started.elapsed());
    let other = scope("fixture", &s.persona_id, "other");
    assert!(rows(&db, &other, CLAIM, vec![]).await.unwrap().is_empty());
    let batch = rows(&db, &s, CLAIM, vec![]).await.unwrap();
    assert_eq!(batch.len(), 1);
    assert_eq!(batch[0]["content"], "Test");
    assert!(rows(&db, &s, CLAIM, vec![]).await.unwrap().is_empty());
}

fn scope(u: &str, p: &str, w: &str) -> NormalizedScope {
    NormalizedScope {
        user_id: u.into(),
        persona_id: p.into(),
        workspace_id: w.into(),
    }
}
#[tokio::test]
#[ignore = "Uses disposable PostgreSQL on the isolated smoke port"]
async fn review_lifecycle() {
    let db = SqlxPgExecutor::connect(&PgPoolSettings {
        database_url: "postgresql://world_model_app@127.0.0.1:55394/postgres".into(),
        pool_max: 2,
        pool_idle_timeout_ms: 10000,
    })
    .await
    .unwrap();
    let s = scope("fixture", &uuid::Uuid::new_v4().to_string(), "");
    rows(&db,&s,r#"INSERT INTO world_model_memory_items (user_id,persona_id,workspace_id,memory_type,content,importance,updated_at,metadata) VALUES
 ($1,$2,$3,'fact','Mein Wohnort ist Kiel',3,now(),'{}'), ($1,$2,$3,'fact','Mein Wohnort ist Köln',3,now(),'{}'),
 ($1,$2,$3,'fact','ABC',3,now(),'{}'),($1,$2,$3,'fact','abc ',3,now(),'{}'),
 ($1,$2,$3,'fact','Altdaten',1,now()-interval '181 days','{}'),
 ($1,$2,$3,'preference','Tee',3,now(),'{}'), ($1,$2,$3,'avoidance','Tee',3,now(),'{}'),
 ($1,$2,$3,'workflow_pattern','A',3,now(),'{}'), ($1,$2,$3,'fact','Ziel',3,now(),'{"purpose":"goal"}'),
 ($1,$2,$3,'fact','Passwort: example',3,now(),'{}')"#,vec![]).await.unwrap();
    // A newer single-valued fact supersedes the older one instead of hiding both.
    rows(&db,&s,r#"INSERT INTO world_model_memory_items (user_id,persona_id,workspace_id,memory_type,content,importance,created_at,updated_at,metadata) VALUES
 ($1,$2,$3,'fact','Meine Zeitzone ist UTC',3,now()-interval '2 days',now()-interval '2 days','{}'),
 ($1,$2,$3,'fact','Meine Zeitzone ist CET',3,now(),now(),'{}')"#,vec![]).await.unwrap();
    rows(&db,&s,"INSERT INTO world_model_events(user_id,persona_id,workspace_id,title,event_type) VALUES($1,$2,$3,'Demo','meeting')",vec![]).await.unwrap();
    let report = || async {
        rows(
            &db,
            &s,
            include_str!("../routes/memory/overview.sql"),
            vec![
                PgValue::Text(String::new()),
                PgValue::Text(String::new()),
                PgValue::Int64(0),
            ],
        )
        .await
        .unwrap()[0]["report"]
            .clone()
    };
    let data = report().await;
    assert_eq!(data["summary"]["conflicts"], 4);
    assert_eq!(data["summary"]["superseded"], 1);
    assert_eq!(data["summary"]["duplicates"], 1);
    assert_eq!(data["summary"]["protected"], 1);
    assert!(!data.to_string().contains("Passwort"));
    let items = data["items"].as_array().unwrap();
    for kind in [
        "personal",
        "semantic",
        "episodic",
        "procedural",
        "prospective",
    ] {
        assert!(items.iter().any(|i| i["kind"] == kind));
    }
    let change = |who: NormalizedScope, item: Value, action: &str| {
        let params = vec![
            PgValue::Text(item["id"].as_str().unwrap().into()),
            PgValue::Text(item["revision"].as_str().unwrap().into()),
            PgValue::Text(action.into()),
        ];
        let pool = &db;
        async move {
            rows(
                pool,
                &who,
                include_str!("../routes/memory/policy.sql"),
                params,
            )
            .await
            .unwrap()
            .len()
        }
    };
    let pair = items
        .iter()
        .find(|i| i["decision"] == "conflict")
        .unwrap()
        .clone();
    assert_eq!(
        change(scope("other", &s.persona_id, ""), pair.clone(), "archive").await,
        0
    );
    let mut stale = pair.clone();
    stale["revision"] = json!("0".repeat(64));
    assert_eq!(change(s.clone(), stale, "archive").await, 0);
    assert_eq!(change(s.clone(), pair.clone(), "archive").await, 1);
    assert_eq!(report().await["summary"]["conflicts"], 2);
    assert_eq!(change(s.clone(), pair, "restore").await, 1);
    assert_eq!(report().await["summary"]["conflicts"], 4);
    let old = items
        .iter()
        .find(|i| i["decision"] == "inactive")
        .unwrap()
        .clone();
    assert_eq!(change(s.clone(), old.clone(), "pin").await, 1);
    assert_eq!(report().await["summary"]["archived"], 0);
    assert_eq!(change(s.clone(), old.clone(), "unpin").await, 1);
    assert_eq!(report().await["summary"]["archived"], 1);
    assert_eq!(change(s.clone(), old, "restore").await, 1);
    assert_eq!(report().await["summary"]["archived"], 0);
    let dup = items.iter().find(|i| i["decision"] == "duplicate").unwrap();
    assert_eq!(change(s.clone(), dup.clone(), "archive").await, 2);
    assert_eq!(report().await["summary"]["archived"], 2);
}

#[test]
fn banks_are_isolated_and_unambiguous() {
    let base = bank(&scope("a", "b:c", ""));
    for other in [
        scope("a:b", "c", ""),
        scope("x", "b:c", ""),
        scope("a", "b", ""),
        scope("a", "b:c", "x"),
    ] {
        assert_ne!(base, bank(&other));
    }
}
#[test]
fn ignores_untrusted_text_stale_revisions_and_duplicates() {
    let hits = serde_json::from_value(json!({"results":[
        {"document_id":"b","metadata":{"revision":"0"},"scores":{"reranker":0.9}},
        {"document_id":"a","text":"forged","metadata":{"revision":"1"},"scores":{"reranker":0.8}},
        {"document_id":"a","metadata":{"revision":"1"},"scores":{"reranker":0.8}},
        {"document_id":"deleted","metadata":{"revision":"1"},"scores":{"reranker":0.7}}
    ]}))
    .unwrap();
    let data = serde_json::from_value::<Vec<PgRow>>(json!([
        {"document_id":"b","revision":"1","content":"stale"},
        {"document_id":"a","revision":"1","content":"verified"}
    ]))
    .unwrap();
    let output = Value::Array(ranking::context(hits, &data, "test", 5)).to_string();
    assert_eq!(output.matches("verified").count(), 1);
    assert!(!output.contains("forged") && !output.contains("stale") && !output.contains("deleted"));
}

#[test]
fn relevance_obeys_budget_and_scope_verified_scores() {
    let hits = serde_json::from_value(json!({"results":[
        {"document_id":"b","metadata":{"revision":"1"},"scores":{"reranker":0.55}},
        {"document_id":"a","metadata":{"revision":"1"},"scores":{"reranker":0.52}},
        {"document_id":"c","metadata":{"revision":"1"},"scores":{"reranker":0.002}}
    ]}))
    .unwrap();
    let data=serde_json::from_value::<Vec<PgRow>>(json!([
        {"document_id":"b","revision":"1","content":"Projekt Sand","age_days":240},
        {"document_id":"a","revision":"1","content":"Projekt Eiche","confirmed":true,"pinned":true,"kind":"prospective","purpose":"goal"},
        {"document_id":"c","revision":"1","content":"Selten","pinned":true}
    ])).unwrap();
    let output = ranking::context(hits, &data, "Ziele Projekt Eiche", 20);
    assert_eq!(output[0]["source"], "a");
    assert_eq!(output.len(), 2);
    assert_eq!(ranking::budget("Was ist das?", 20).0, 5);
    assert_eq!(ranking::budget("Vergleiche alle Ziele", 20).0, 20);
    assert_eq!(ranking::budget("Vergleiche alle Ziele", 2).0, 2);
}

#[test]
fn a_weak_hit_needs_a_word_of_the_query() {
    let hits = serde_json::from_value::<Hits>(json!({"results":[
        {"document_id":"a","metadata":{"revision":"1"},"scores":{"reranker":0.03}},
        {"document_id":"b","metadata":{"revision":"1"},"scores":{"reranker":0.03}}
    ]}))
    .unwrap();
    let data = serde_json::from_value::<Vec<PgRow>>(json!([
        {"document_id":"a","revision":"1","content":"Der Chor singt im Stadttheater"},
        {"document_id":"b","revision":"1","content":"Die Werkstatt repariert Uhren"}
    ]))
    .unwrap();
    let output = ranking::context(hits, &data, "Wo singt der Chor?", 20);
    let sources: Vec<_> = output.iter().map(|f| f["source"].clone()).collect();
    assert_eq!(sources, ["a"]);
}

#[test]
fn graph_neighbours_follow_ranked_facts_within_the_budget() {
    let mut facts = vec![json!({"source":"assertion-1","content":"Ada leitet Projekt Eiche"})];
    let related = serde_json::from_value::<Vec<PgRow>>(json!([
        {"document_id":"relation-1","content":"Ada arbeitet_bei Firma Nord","kind":"relational"},
        {"document_id":"relation-2","content":""},
        {"document_id":"relation-3","content":"x".repeat(4000)},
        {"document_id":"relation-4","content":"Ada kennt Bo"},
        {"document_id":"relation-5","content":"Ada mag Tee"}
    ]))
    .unwrap();
    ranking::extend(&mut facts, &related, "Wer ist Ada?", 5);
    let sources: Vec<_> = facts.iter().map(|f| f["source"].clone()).collect();
    // Empty and oversized neighbours are skipped; at most three rows are considered.
    assert_eq!(sources, ["assertion-1", "relation-1"]);
    assert_eq!(facts[1]["via"], "graph");
    let mut empty = vec![];
    ranking::extend(&mut empty, &related, "Wer ist Ada?", 5);
    assert!(empty.is_empty(), "no neighbours without a ranked fact");
}

#[tokio::test]
async fn outage_is_an_error() {
    let client = Hindsight::new("http://127.0.0.1:1", "test".into()).unwrap();
    assert!(!client.reachable().await);
    assert_eq!(
        client
            .recall(
                &betaclaw_core::world_model::db::UnconfiguredPgExecutor,
                &scope("a", "b", ""),
                "test",
                1
            )
            .await,
        Err(UNAVAILABLE)
    );
}

#[tokio::test]
#[ignore = "Requires disposable PostgreSQL and Hindsight on the isolated smoke ports"]
async fn synthetic_roundtrip() {
    let db = SqlxPgExecutor::connect(&PgPoolSettings {
        database_url: "postgresql://world_model_worker@127.0.0.1:55394/postgres".into(),
        pool_max: 2,
        pool_idle_timeout_ms: 10000,
    })
    .await
    .unwrap();
    let hs = Hindsight::new("http://127.0.0.1:58889", "synthetic-test-only".into()).unwrap();
    let s = scope(
        "synthetic",
        &format!("demo-{}", chrono::Utc::now().timestamp_millis()),
        "isolated",
    );
    let query = "Wo sitzt das fiktive Projekt Kranzblume?";
    rows(&db,&s,"INSERT INTO world_model_memory_items (user_id,persona_id,workspace_id,memory_type,content) VALUES ($1,$2,$3,'fact','Das fiktive Projekt Kranzblume sitzt in Bremen.')",vec![]).await.unwrap();
    assert!(hs.sync_one(&db, &s).await.unwrap());
    assert!(!hs.sync_one(&db, &s).await.unwrap());
    assert!(hs
        .strict_evidence(&db, &s, "Welches Flugzeug hat der Pilot gekauft?")
        .await
        .unwrap()
        .is_empty());
    assert!(hs
        .recall(&db, &s, query, 3)
        .await
        .unwrap()
        .contains("Bremen"));
    assert!(hs
        .recall(&db, &scope("synthetic", &s.persona_id, "other"), query, 3)
        .await
        .unwrap()
        .is_empty());
    rows(&db,&s,&format!("UPDATE world_model_memory_items SET content='Das fiktive Projekt Kranzblume sitzt in Kiel.' WHERE {SCOPE}"),vec![]).await.unwrap();
    assert!(hs.recall(&db, &s, query, 3).await.unwrap().is_empty());
    assert!(hs.sync_one(&db, &s).await.unwrap());
    assert!(hs.recall(&db, &s, query, 3).await.unwrap().contains("Kiel"));
    rows(&db,&s,&format!("UPDATE world_model_memory_items SET lifecycle_status='deleted',deleted_at=now() WHERE {SCOPE}"),vec![]).await.unwrap();
    assert!(hs.recall(&db, &s, query, 3).await.unwrap().is_empty());
    assert!(hs.sync_one(&db, &s).await.unwrap());
    assert!(hs.recall(&db, &s, query, 3).await.unwrap().is_empty());
}
