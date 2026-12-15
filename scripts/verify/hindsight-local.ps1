# Verify IDs, revisions and actual units without printing any text or scope IDs.
[CmdletBinding()]
param([switch]$ReprocessEmpty)
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '../..')
$secret = (Get-Content (Join-Path $root '.env.local') | Where-Object { $_ -match '^HINDSIGHT_API_KEY=' }) -split '=',2
if (!$secret[1]) { throw 'Missing local Hindsight key' }
$headers = @{ Authorization = 'Bearer ' + $secret[1].Trim('"') }
$base = 'http://127.0.0.1:58888/v1/default/banks'
$inventory = @'
SELECT coalesce(json_agg(entries),'[]') FROM (
  SELECT user_id,persona_id,workspace_id,document_id,revision,fingerprint
  FROM world_model_hindsight_current WHERE revision<>''
) entries
'@ | docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' betaclaw-world-model-postgres psql -X -U clawtest -d clawtest -qAt -v ON_ERROR_STOP=1
if ($LASTEXITCODE -ne 0) { throw 'Inventory failed' }
$rows = ConvertFrom-Json -InputObject ($inventory -join "`n") -NoEnumerate
$banks = @{}
foreach ($item in $rows) {
  $tuple = ConvertTo-Json -Compress -InputObject @($item.user_id,$item.persona_id,$item.workspace_id)
  $bank = 'bc-' + [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData([System.Text.Encoding]::UTF8.GetBytes($tuple))).ToLowerInvariant()
  if (!$banks.ContainsKey($bank)) { $banks[$bank] = @{} }
  $banks[$bank][$item.document_id]=$item
}
$valid=0
$empty=0
$mismatched=0
$other=0
foreach ($bank in $banks.Keys) {
  $offset=0
  do {
    $page=Invoke-RestMethod "$base/$bank/documents?limit=100&offset=$offset" -Headers $headers -MaximumRedirection 0 -TimeoutSec 30
    foreach ($doc in $page.items) {
      $row=$banks[$bank][$doc.id]
      if (!$row) { $other++;continue }
      if ($doc.document_metadata.revision -cne $row.revision -or $row.revision -cne $row.fingerprint) { $mismatched++;continue }
      if ($doc.memory_unit_count -gt 0) { $valid++;continue }
      $empty++
      if ($ReprocessEmpty -and $doc.memory_unit_count -eq 0 -and $doc.id -cmatch '^[a-z]+-[a-f0-9-]{36}$') {
        $null=Invoke-RestMethod "$base/$bank/documents/$($doc.id)/reprocess" -Method Post -Headers $headers -MaximumRedirection 0 -TimeoutSec 120
      }
    }
    $offset+=$page.items.Count
  } while ($page.items.Count -gt 0 -and $offset -lt $page.total)
}
[pscustomobject]@{Expected=$rows.Count; Verified=$valid; Empty=$empty; Different=$mismatched; Missing=$rows.Count-$valid-$empty-$mismatched; Additional=$other; Banks=$banks.Count}
