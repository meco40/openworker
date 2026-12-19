//! Live driver regression check; creates only a connection-local temporary table.
use betaclaw_core::world_model::{
    db::{PgExecutor, PgStatement, PgValue},
    driver::{PgPoolSettings, SqlxPgExecutor},
};
use serde_json::json;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let executor = SqlxPgExecutor::connect(&PgPoolSettings {
        database_url: std::env::var("BETACLAW_TEST_DATABASE_URL")?,
        pool_max: 1,
        pool_idle_timeout_ms: 1000,
    })
    .await?;
    let session = executor.connect().await?;
    session
        .query(PgStatement::new(
            "CREATE TYPE pg_temp.driver_probe_enum AS ENUM ('ready')",
        ))
        .await?;
    session.query(PgStatement::new("CREATE TEMP TABLE driver_probe (id UUID, at TIMESTAMPTZ, payload JSONB, n SMALLINT, label TEXT, ids UUID[], confidence REAL)")).await?;
    let id = "12345678-1234-1234-1234-123456789abc";
    let result = session
        .query(PgStatement::with_params(
            "INSERT INTO driver_probe VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *",
            vec![
                PgValue::Text(id.into()),
                PgValue::Text("2026-10-29T00:00:00.000Z".into()),
                PgValue::Text("{\"ok\":true}".into()),
                PgValue::Int64(3),
                PgValue::Text("scope".into()),
                PgValue::TextArray(vec![id.into()]),
                PgValue::Float64(0.25),
            ],
        ))
        .await?;
    assert_eq!(result.rows[0],json!({"id":id,"at":"2026-10-29T00:00:00.000Z","payload":{"ok":true},"n":3,"label":"scope","ids":[id],"confidence":0.25}).as_object().unwrap().clone());
    let temporal = session
        .query(PgStatement::with_params(
            "SELECT $1::timestamptz AS instant, $2::timestamp AS wall, $3::date AS day, $4::timestamp AS missing, $5::date AS absent",
            vec![
                PgValue::Text("1969-12-31T23:59:59.987654-01:00".into()),
                PgValue::Text("1969-12-31T23:59:59.123456".into()),
                PgValue::Text("2024-02-29".into()),
                PgValue::Null,
                PgValue::Null,
            ],
        ))
        .await?;
    let row = &temporal.rows[0];
    assert_eq!(row["instant"], "1970-01-01T00:59:59.987Z");
    assert_eq!(row["wall"], "1969-12-31T23:59:59.123456");
    assert_eq!(row["day"], "2024-02-29");
    assert!(row["missing"].is_null() && row["absent"].is_null());
    let cast = session
        .query(PgStatement::with_params(
            "SELECT $1::int4 + 1 AS value",
            vec![PgValue::Text("3".into())],
        ))
        .await?;
    assert_eq!(cast.rows[0]["value"], 4);
    let enumeration = session
        .query(PgStatement::with_params(
            "SELECT $1::pg_temp.driver_probe_enum AS value",
            vec![PgValue::Text("ready".into())],
        ))
        .await?;
    assert_eq!(enumeration.rows[0]["value"], "ready");
    let null = session
        .query(PgStatement::with_params(
            "INSERT INTO driver_probe (id,at,payload) VALUES ($1,$2,$3) RETURNING id,at,payload",
            vec![PgValue::Null, PgValue::Null, PgValue::Null],
        ))
        .await?;
    assert!(null.rows[0].values().all(|value| value.is_null()));
    let void = session
        .query(PgStatement::new("SELECT pg_sleep(0) AS result"))
        .await?;
    assert!(void.rows[0]["result"].is_null());
    session.release();

    // A session dropped mid-transaction (a cancelled request) must not hand its open
    // transaction and scope to the next caller of the one pooled connection.
    let cancelled = executor.connect().await?;
    cancelled.query(PgStatement::new("BEGIN")).await?;
    cancelled
        .query(PgStatement::new(
            "SELECT set_config('world_model.user_id', 'cancelled', true)",
        ))
        .await?;
    drop(cancelled);
    let next = executor
        .query(PgStatement::new(
            "SELECT coalesce(current_setting('world_model.user_id', true), '') AS scope",
        ))
        .await?;
    assert_eq!(
        next.rows[0]["scope"], "",
        "cancelled transaction leaked into the pool"
    );

    executor.close().await;
    println!("PostgreSQL driver: typed parameters, UUID/array/JSON/timestamp/null/VOID and cancellation passed");
    Ok(())
}
