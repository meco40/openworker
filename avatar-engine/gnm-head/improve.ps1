#requires -Version 7.4
[CmdletBinding()]
param(
    [ValidateSet('All','Oral','Hair','Tongue')][string]$Target = 'All',
    [ValidateRange(1,10)][int]$MaxRounds = 1,
    [string]$Model = (Join-Path $PSScriptRoot '../../.local/creator20/10/StudioKopf'),
    [string]$Corpus = (Join-Path $PSScriptRoot '../../.local/creator20/10/proof/corpus447')
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
. (Join-Path $PSScriptRoot 'studio_gpu.ps1')

function Get-ModelHashes {
    $hashes = [ordered]@{}
    foreach ($file in (Get-ChildItem -LiteralPath $Model -File | Sort-Object Name)) {
        if ($file.Extension -in '.safetensors','.task') {
            $hashes[$file.Name] = (Get-FileHash -LiteralPath (Get-StudioPath $file.FullName).FullName).Hash
        }
    }
    $hashes
}

function Publish-StudioFit($Part, $Before, $Run, $Training) {
    $name = $Part + '.safetensors'
    $scores = Get-Content -LiteralPath (Get-StudioPath (Join-Path $Run 'scores.json')).FullName -Raw | ConvertFrom-Json
    if ($scores.target -cne $Part -or $scores.eligible -isnot [bool] -or
        $scores.original -ne $Before[$name] -or $scores.reasons -isnot [array]) {
        throw 'Ungültiger Trainingsbericht.'
    }
    if (!$scores.eligible) { return 'beibehalten' }
    $timing = $scores.timing.trial
    if (!$scores.active -or !$scores.trial -or $timing.frames -ne 217 -or
        $timing.mean_ms -le 0 -or $timing.p95_ms -le 0 -or
        $timing.mean_ms -gt (1000/24) -or $timing.p95_ms -gt (1000/24)) {
        throw 'Fehlender Vergleich oder Bildbudget überschritten.'
    }
    $trial = (Get-StudioPath (Join-Path $Run $name)).FullName
    if ($scores.reasons.Count -or $scores.original -eq $scores.candidate -or
        (Get-FileHash -LiteralPath $trial).Hash -ne $scores.candidate -or
        (Get-ModelHashes | ConvertTo-Json -Compress) -cne ($Before | ConvertTo-Json -Compress)) {
        throw 'Kalibrierung, Kandidat oder Bewertung hat sich geändert. Keine Übernahme.'
    }
    $backup = Join-Path $Training ('previous-' + $name)
    if (Test-Path -LiteralPath $backup) { $null = Get-StudioPath $backup }
    [IO.File]::Replace($trial, (Join-Path $Model $name), $backup)
    'übernommen'
}

$lab = Join-Path $PSScriptRoot '../../.local/creator20'
$Model = (Get-StudioPath $Model).FullName
$training = [IO.Directory]::CreateDirectory($Model + '-training').FullName
$null = Get-StudioPath $training
$parts = [ordered]@{ Oral='oral'; Hair='turn_hair'; Tongue='tongue' }
$lock = [IO.File]::Open((Join-Path $training 'run.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    foreach ($key in $parts.Keys) {
        if ($Target -ne 'All' -and $key -ne $Target) { continue }
        $part = $parts[$key]
        for ($round=1; $round -le $MaxRounds; $round++) {
            $before = Get-ModelHashes
            if (!$before[$part + '.safetensors']) { throw "Fehlende Erstkalibrierung für $part." }
            $id = (Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '-' + $part
            $run = (New-Item -ItemType Directory -Path (Join-Path $training $id)).FullName
            $gpu = @(Get-StudioGpu $Model)
            $gpu += @('-e','HF_HUB_OFFLINE=1','-e','TRANSFORMERS_OFFLINE=1')
            $gpu += Get-StudioMount (Join-Path $lab 'aufnahme-studio-v2') clips
            $gpu += Get-StudioMount (Join-Path $lab '09/models/wav2vec2-base-960h') voice
            $gpu += Get-StudioMount (Join-Path $lab '10/proof/blind467') blind
            $gpu += Get-StudioMount (Join-Path $lab 'gnm-01/dental/learning/combined') learning
            $gpu += Get-StudioMount (Join-Path $lab 'gnm-01/dental/holdout/combined/holdout') unseen
            if ($part -eq 'tongue') {
                $gpu += Get-StudioMount $Corpus corpus
                $gpu += Get-StudioMount (Join-Path $lab 'gnm-models/gnm-v4/v4_0') gnm
            } else {
                $gpu += Get-StudioMount (Join-Path $lab 'ready/hub/checkpoints') checkpoints
            }
            if ($round -gt 1) {
                $gpu += Get-StudioMount $initial initial.json
            }
            $gpu += Get-StudioMount $run out -Writable
            docker @gpu betaclaw-gnm:live /code/gnm-head/improve.py $part
            $outcome = Publish-StudioFit $part $before $run $training
            Write-Output "$part $outcome  $run\scores.json"
            if ($outcome -ne 'übernommen') { break }
            if ($round -eq 1) { $initial = Join-Path $run 'scores.json' }
        }
    }
} finally {
    $lock.Dispose()
}
