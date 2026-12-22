<#
.SYNOPSIS
Extract identity-free 383-dim GNM anatomical expressions from any person's photos or videos
and save them as StudioKopf/moods.safetensors for Nicole.

.EXAMPLE
# Automatically mine neutral + all 5 moods from one expressive video (GPU-accelerated):
pwsh -File avatar-engine/gnm-head/extract_moods.ps1 -Video "C:\clips\speaker.mp4" -Cuda

# Or specify individual photos/videos per mood:
pwsh -File avatar-engine/gnm-head/extract_moods.ps1 `
  -Neutral C:\clips\neutral.jpg -Amazed C:\clips\erstaunt.jpg -Update
#>
param(
    [string]$Video,
    [string]$Neutral,
    [string]$Thoughtful,
    [string]$Smile,
    [string]$Amazed,
    [string]$Empathetic,
    [string]$Playful,
    [double]$Strength = 0.9,
    [int]$MaxFrames = 220,
    [switch]$Cuda,
    [switch]$AllowOpenMouth,
    [switch]$Update,
    [string]$DebugDir,
    [int]$Threads = 8
)

$ErrorActionPreference = 'Stop'

function Resolve-CleanPath([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.PSProvider.Name -ne 'FileSystem' -or $item.FullName.Contains(',')) {
        throw "Ungültiger Pfad: $Path"
    }
    return $item.FullName
}

$repoRoot = Resolve-Path (Join-Path $PSScriptRoot '../..')
$codeDir = Resolve-CleanPath (Join-Path $PSScriptRoot '..')
$modelDir = Resolve-CleanPath (Join-Path $repoRoot '.local/creator20/10/StudioKopf')
$gnmModelsDir = Resolve-CleanPath (Join-Path $repoRoot '.local/creator20/gnm-models')

$dockerArgs = @(
    'run', '--rm', '--network', 'none', '--pull', 'never',
    '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=2g',
    '-e', 'HOME=/tmp',
    '-e', 'PYTHONPATH=/code/gnm-head:/code/ehm-3dgs',
    '--mount', "type=bind,src=$codeDir,dst=/code,readonly",
    '--mount', "type=bind,src=$modelDir,dst=/model",
    '--mount', "type=bind,src=$gnmModelsDir,dst=/models,readonly"
)
if ($Cuda) { $dockerArgs += @('--gpus', 'all') }

$pyArgs = @(
    '/code/gnm-head/extract_moods.py',
    '--model', '/model',
    '--gnm', '/models/gnm-v4/v4_0/gnm_head.npz',
    '--models', '/models',
    '--strength', "$Strength",
    '--threads', "$Threads"
)
if ($Cuda) { $pyArgs += '--cuda' }
if ($AllowOpenMouth) { $pyArgs += '--allow-open-mouth' }
if ($Update) { $pyArgs += '--update' }

if (-not [string]::IsNullOrWhiteSpace($DebugDir)) {
    $dbg = [IO.Directory]::CreateDirectory($DebugDir).FullName
    $dockerArgs += @('--mount', "type=bind,src=$dbg,dst=/debug")
    $pyArgs += @('--debug-dir', '/debug')
}

if (-not [string]::IsNullOrWhiteSpace($Video)) {
    $full = Resolve-CleanPath $Video
    $ext = [IO.Path]::GetExtension($full).ToLowerInvariant()
    $dst = "/in_video$ext"
    $dockerArgs += @('--mount', "type=bind,src=$full,dst=$dst,readonly")
    $pyArgs += @('--auto-video', $dst, '--max-frames', "$MaxFrames")
} else {
    if ([string]::IsNullOrWhiteSpace($Neutral)) {
        throw 'Bitte entweder -Video oder -Neutral + mindestens eine Mimik angeben.'
    }
    $inputs = [ordered]@{
        neutral    = $Neutral
        thoughtful = $Thoughtful
        smile      = $Smile
        amazed     = $Amazed
        empathetic = $Empathetic
        playful    = $Playful
    }
    $hasMood = $false
    foreach ($key in $inputs.Keys) {
        $val = $inputs[$key]
        if ([string]::IsNullOrWhiteSpace($val)) { continue }
        $full = Resolve-CleanPath $val
        $ext = [IO.Path]::GetExtension($full).ToLowerInvariant()
        $dst = "/in_$key$ext"
        $dockerArgs += @('--mount', "type=bind,src=$full,dst=$dst,readonly")
        $pyArgs += @("--$key", $dst)
        if ($key -ne 'neutral') { $hasMood = $true }
    }
    if (-not $hasMood) {
        throw 'Bitte mindestens eine Mimik angeben (-Thoughtful, -Smile, -Amazed, -Empathetic oder -Playful).'
    }
}

$dockerArgs += @('--entrypoint', 'python3', 'betaclaw-gnm:tracker')
$dockerArgs += $pyArgs

Write-Host 'Starte GNM GMR-Mimik-Extraktion (identitätsfrei) ...'
& docker @dockerArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$running = docker ps -q --filter ancestor=betaclaw-gnm:live
if ($running) {
    Write-Host 'Starte GNM-Live-Worker neu, damit die neuen Mimiken aktiv werden ...'
    docker rm -f $running | Out-Null
}
Write-Host 'Fertig! Seite im Browser neu laden (F5), um die neuen GNM-Mimiken live zu sehen.'
