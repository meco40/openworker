# Only the native BetaClaw developer database. Dry run unless explicitly requested.
[CmdletBinding()]
param([switch]$Apply)
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..')
$manifest = Join-Path $root '.local/rust-dev/hindsight-scopes.json'
function Invoke-LocalInventory([string]$Statement) {
  $output = $Statement | docker exec -i betaclaw-world-model-postgres psql -X -qAt -U clawtest -d clawtest -v ON_ERROR_STOP=1
  if ($LASTEXITCODE -ne 0) { throw 'Local Hindsight inventory failed.' }
  $output -join "`n"
}
$scopes = Invoke-LocalInventory @'
SELECT coalesce(json_agg(scopes),'[]') FROM (
 SELECT DISTINCT user_id,persona_id,workspace_id FROM world_model_memory_review
 WHERE decision IN ('ready','duplicate') AND user_id<>'' AND persona_id<>''
 UNION SELECT DISTINCT user_id,persona_id,workspace_id FROM world_model_hindsight
) scopes;
'@
$validated = ConvertFrom-Json -InputObject $scopes -NoEnumerate
if ($validated -isnot [array]) { throw 'Invalid inventory format' }
Write-Output "Scopes $($validated.Count)"
$sql = @'
BEGIN ISOLATION LEVEL REPEATABLE READ;
CREATE TEMP TABLE eligible ON COMMIT DROP AS
 SELECT user_id,persona_id,workspace_id,document_id,decision
 FROM world_model_memory_review WHERE NOT enrolled AND decision IN ('ready','duplicate')
 AND user_id<>'' AND persona_id<>'';
SELECT decision,count(*) FROM eligible GROUP BY decision ORDER BY decision;
INSERT INTO world_model_hindsight (user_id,persona_id,workspace_id,document_id)
 SELECT user_id,persona_id,workspace_id,document_id FROM eligible ON CONFLICT DO NOTHING;
'@
if (!$Apply) {
  Invoke-LocalInventory ($sql + "`nROLLBACK;")
  return
}
if (!(Test-Path -LiteralPath (Split-Path $manifest))) { throw 'Native development store not found.' }
Invoke-LocalInventory ($sql + "`nCOMMIT;")
$temp = "$manifest.$PID.tmp"
Set-Content -LiteralPath $temp -Value $scopes -Encoding utf8NoBOM
[IO.File]::Move($temp,$manifest,$true)
Write-Output 'Registered eligible source IDs. Monitor the scheduler for completion.'
