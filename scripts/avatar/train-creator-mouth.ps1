#requires -Version 7.0
[CmdletBinding()]
param(
    [string]$Package = (Join-Path $HOME 'Downloads\Creator-Zielavatar.bcdataset'),
    [string]$OutputRoot = (Join-Path $PSScriptRoot '..\..\.local\creator-mouth'),
    [string]$Image = 'pytorch/pytorch:2.7.1-cuda12.8-cudnn9-devel',
    [ValidateSet('cuda', 'cpu')]
    [string]$Device = 'cuda'
)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Bitte unter Windows mit PowerShell 7 starten.' }

function Resolve-LocalPath([string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path) -or $Path -match '^[\\/]{2}|[\x00-\x1f"<>|*?]') {
        throw 'Bitte einen lokalen Windows-Pfad angeben.'
    }
    $full = [IO.Path]::GetFullPath($Path, $PWD.ProviderPath)
    if ($full -notmatch '^[A-Za-z]:\\[^:]+$') { throw 'Lokaler Pfad mit Laufwerk erforderlich.' }
    $current = [IO.Path]::GetPathRoot($full)
    if ([IO.DriveInfo]::new($current).DriveType -notin 'Fixed', 'Removable') {
        throw 'Nur lokale Datenträger sind erlaubt.'
    }
    foreach ($part in $full.Substring($current.Length).Split('\', [StringSplitOptions]::RemoveEmptyEntries)) {
        if ($part -match '[. ]$') { throw 'Pfadteile dürfen nicht mit Punkt oder Leerzeichen enden.' }
        $current = [IO.Path]::Combine($current, $part)
        if ((Test-Path -LiteralPath $current) -and
            ((Get-Item -LiteralPath $current -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Keine Links oder Verzeichnisumleitungen verwenden: $current"
        }
    }
    return $current
}

$bundle = Resolve-LocalPath $Package
$root = Resolve-LocalPath $OutputRoot
$runner = Resolve-LocalPath $PSScriptRoot
if ($bundle -notlike '*.bcdataset' -or -not [IO.File]::Exists($bundle)) {
    throw "Zielpaket fehlt. Mit -Package den Pfad zur exportierten .bcdataset angeben: $bundle"
}
if ($root.Contains(',') -or $runner.Contains(',')) {
    throw 'Docker benötigt Projekt- und Ausgabeordner ohne Komma.'
}
$repo = [IO.Path]::GetFullPath((Join-Path $runner '..\..'))
$relative = [IO.Path]::GetRelativePath($repo, $root)
if (-not [IO.Path]::IsPathRooted($relative) -and $relative -notmatch '^(\.\.|\.local)(\\|$)') {
    throw 'Bitte einen privaten Ausgabeordner unter .local oder außerhalb des Projekts wählen.'
}

foreach ($tool in 'node', 'ffmpeg', 'ffprobe', 'docker') {
    if (-not (Get-Command $tool -CommandType Application -ErrorAction SilentlyContinue)) {
        throw "$tool fehlt im PATH. Voraussetzungen in scripts/avatar/CREATOR_NEURAL_RENDERER.md prüfen."
    }
}
if ($Image -cne 'pytorch/pytorch:2.7.1-cuda12.8-cudnn9-devel' -and
    $Image -cnotmatch '^(sha256:)?[0-9a-f]{12,64}$') {
    throw 'Für -Image die lokale Docker-Image-ID angeben.'
}
# Resolve the context locally, then pin both the named pipe and the inspected image.
$endpoint = docker context inspect --format '{{.Endpoints.docker.Host}}'
if ($LASTEXITCODE -ne 0 -or $endpoint -notmatch '^npipe:////\./pipe/[\w.-]+$') {
    throw 'Bitte einen lokalen Docker-Kontext mit Windows Named Pipe verwenden.'
}
$imageId = docker --host $endpoint image inspect --format '{{.Id}}' $Image
if ($LASTEXITCODE -ne 0 -or $imageId -cnotmatch '^sha256:[0-9a-f]{64}$') {
    throw 'Lokales Image nicht verfügbar. Docker Desktop und -Image prüfen. Kein Download.'
}

$run = Join-Path $root ('Lauf-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N'))
$source = Join-Path $run 'quellen'
$prepared = Join-Path $run 'vorbereitet'
$output = Join-Path $run 'ausgabe'
$model = Join-Path $output 'modell'
[IO.Directory]::CreateDirectory($root) | Out-Null
New-Item -ItemType Directory -Path $run | Out-Null
Write-Host "Privater Lauf: $run"

Write-Host '1/3 Zielpaket prüfen und entpacken …'
node (Join-Path $runner 'creator-dataset.mjs') extract $bundle $source
if ($LASTEXITCODE -ne 0) { throw 'Zielpaket konnte nicht entpackt werden.' }
$manifest = Join-Path $source 'avatar-dataset.json'
$dataset = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
$reference = $dataset.photos | Where-Object role -EQ 'train' | Select-Object -First 1
if ($dataset.kind -ne 'appearance' -or -not $reference) {
    throw 'Zielaufnahmen mit dem gewählten Porträt als erstem Lernfoto exportieren. Kein Bewegungspaket verwenden.'
}

Write-Host '2/3 Zielbilder und Gesichtspunkte vorbereiten …'
node (Join-Path $runner 'prepare-creator-renderer.mjs') $manifest $prepared --appearance --size 512 --max-frames 120 --mouth-detail
if ($LASTEXITCODE -ne 0) { throw 'Aufbereitung fehlgeschlagen. Quellen und lokale Voraussetzungen prüfen.' }

$Device = $Device.ToLowerInvariant()
Write-Host "3/3 Mundmodell lernen und Prüfclip auswerten ($Device) …"
New-Item -ItemType Directory -Path $output | Out-Null
$options = @('run', '--rm', '--pull', 'never', '--network', 'none')
if ($Device -eq 'cuda') { $options += @('--gpus', 'device=0') }
$options += @(
    '--mount', "type=bind,source=$runner,target=/runner,readonly"
    '--mount', "type=bind,source=$prepared,target=/in,readonly"
    '--mount', "type=bind,source=$output,target=/out"
    $imageId, 'python', '-B', '/runner/creator_mouth.py'
    '--manifest', '/in/frames.json', '--subject', 'project-target'
    '--output', '/out/modell', '--device', $Device, '--compare', '--mouth-detail'
)
docker --host $endpoint @options
if ($LASTEXITCODE -ne 0) { throw 'Mundtraining fehlgeschlagen. Docker-Ausgabe prüfen. Keine Teilergebnisse importieren.' }

foreach ($name in 'Mundmodell.bcmouth', 'Bildvergleich.json', 'report.json') {
    $file = Get-Item -LiteralPath (Join-Path $model $name)
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $file.Length -eq 0) {
        throw "Ungültige Ausgabe: $name"
    }
}
$weights = Get-Item -LiteralPath (Join-Path $model 'Mundmodell.bcmouth')
if ($weights.Length -gt 850000) { throw 'Das Mundmodell überschreitet die Importgrenze.' }
$mouth = Get-Content -LiteralPath $weights.FullName -Raw | ConvertFrom-Json
if ($mouth.format -cne 'betaclaw.creator.mouth' -or $mouth.version -ne 1 -or
    $mouth.width -ne 96 -or $mouth.height -ne 64 -or $mouth.reference -cne $reference.sha256) {
    throw 'Modellformat oder Referenz stimmt nicht mit dem erwarteten Mundmodell überein.'
}
$report = Get-Content -LiteralPath (Join-Path $model 'report.json') -Raw | ConvertFrom-Json
if (-not $report.metricGate) { Write-Warning 'Offline-Prüfung nicht bestanden. Ergebnis kritisch prüfen.' }
Write-Host "Bildvergleich: $model\Bildvergleich.json"
Write-Host "Offline-Messwerte: $model\report.json"
Write-Host "Nach Sichtprüfung in Profilwerkstatt → Mundmodell importieren: $model\Mundmodell.bcmouth"
