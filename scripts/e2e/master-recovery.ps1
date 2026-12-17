# Only disposable, private Docker resources are used. No host database or .env file.
$ErrorActionPreference = 'Stop'
$env:M3_TEST_RUN_ID = [guid]::NewGuid().ToString('N')
$id = "master-restart-$env:M3_TEST_RUN_ID"
$pg = "$id-db"
$env:POSTGRES_PASSWORD = [guid]::NewGuid().ToString('N')
$env:WORLD_MODEL_APP_ROLE_PASSWORD = [guid]::NewGuid().ToString('N')
$env:WORLD_MODEL_WORKER_ROLE_PASSWORD = [guid]::NewGuid().ToString('N')
$env:WORLD_MODEL_ADMIN_DATABASE_URL = "postgresql://postgres:$($env:POSTGRES_PASSWORD)@m3-postgres:5432/m3_recovery_test"
$env:M3_TEST_DATABASE_URL = "postgresql://world_model_app:$($env:WORLD_MODEL_APP_ROLE_PASSWORD)@m3-postgres:5432/m3_recovery_test"
function Invoke-TestDocker {
    docker @args
    if ($LASTEXITCODE) { throw "Docker test step failed ($LASTEXITCODE)" }
}
function Wait-TestDatabase {
    for ($i=0; $i -lt 60; $i++) {
        docker exec $pg pg_isready -q -h 127.0.0.1 -U postgres -d m3_recovery_test
        if (!$LASTEXITCODE) { return }
        Start-Sleep -Milliseconds 500
    }
    throw 'Test database unavailable'
}
function Wait-TestMarker($marker) {
    for ($i=0; $i -lt 240; $i++) {
        if ((docker inspect -f '{{.State.Running}}' $id) -ne 'true') { break }
        docker exec $id test -f "/m3-control/$env:M3_TEST_RUN_ID/$marker"
        if (!$LASTEXITCODE) { return }
        Start-Sleep -Milliseconds 500
    }
    docker logs --tail 18 $id
    throw "Timeout waiting for $marker"
}
$image = 'rust:1.94-bookworm'
$build = @('run','--rm','-v','./rust:/app','-v','betaclaw-cargo-registry:/usr/local/cargo/registry','-v','betaclaw-rust-target:/app/target','-v','betaclaw-rustup:/usr/local/rustup','-w','/app',$image)
$binary = Invoke-TestDocker @build cargo test --locked --features test-support -p betaclaw-gateway --lib --no-run --message-format=json |
    ForEach-Object { ($_ | ConvertFrom-Json).executable } | Where-Object { $_ -match '/betaclaw_gateway-[a-f0-9]+$' } | Select-Object -Last 1
if (!$binary) { throw 'No gateway test binary' }
Invoke-TestDocker @build cargo build --locked --features test-support --bin betaclaw-scheduler
$base = @('--network',$id,'-v','betaclaw-rust-target:/app/target:ro','-v','./rust/crates/betaclaw-world-model/migrations:/app/rust/crates/betaclaw-world-model/migrations:ro','-w','/app')
Invoke-TestDocker network create --internal $id | Out-Null
try {
    Invoke-TestDocker run -d --name $pg --network $id --network-alias m3-postgres -e POSTGRES_PASSWORD -e POSTGRES_DB=m3_recovery_test pgvector/pgvector:pg17 | Out-Null
    Wait-TestDatabase
    Invoke-TestDocker run --rm @base -e WORLD_MODEL_ADMIN_DATABASE_URL -e WORLD_MODEL_APP_ROLE_PASSWORD -e WORLD_MODEL_WORKER_ROLE_PASSWORD $image /app/target/debug/betaclaw-scheduler migrate --provision-roles --apply | Out-Null
    Invoke-TestDocker run -d --name $id @base --tmpfs /m3-control -e M3_TEST_DATABASE_URL -e M3_TEST_RUN_ID $image $binary postgres_restart_preserves_action_idempotency --ignored --nocapture | Out-Null
    Wait-TestMarker 'stop.request'
    Invoke-TestDocker stop -t 10 $pg | Out-Null
    Invoke-TestDocker exec $id touch "/m3-control/$env:M3_TEST_RUN_ID/stopped"
    Wait-TestMarker 'start.request'
    Invoke-TestDocker start $pg | Out-Null
    Wait-TestDatabase
    Invoke-TestDocker exec $id touch "/m3-control/$env:M3_TEST_RUN_ID/ready"
    $exitCode = Invoke-TestDocker wait $id
    docker logs $id
    if ($exitCode -ne '0') { throw 'Master recovery test failed' }
} finally {
    docker rm --force --volumes $id $pg 2>$null | Out-Null
    docker network rm $id | Out-Null
}
