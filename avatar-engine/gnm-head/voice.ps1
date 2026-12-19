#requires -Version 7.4
param([switch]$Dialog)
$ErrorActionPreference = 'Stop'
function Invoke-VoiceWorker([string]$Tool, [string[]]$Arguments, [byte[]]$Payload) {
    $spec = [Diagnostics.ProcessStartInfo]::new($Tool)
    $spec.UseShellExecute = $false
    $spec.CreateNoWindow = $true
    $spec.RedirectStandardInput = $true
    $spec.RedirectStandardOutput = $true
    foreach ($arg in $Arguments) { $spec.ArgumentList.Add($arg) }
    $process = [Diagnostics.Process]::Start($spec)
    $buffer = [IO.MemoryStream]::new()
    try {
        $reader = $process.StandardOutput.BaseStream.CopyToAsync($buffer)
        $process.StandardInput.BaseStream.Write($Payload)
        $process.StandardInput.Close()
        if (!$process.WaitForExit(60000)) {
            $process.Kill($true)
            throw 'Zeitüberschreitung bei der Sprachsynthese.'
        }
        $reader.GetAwaiter().GetResult() | Out-Null
        if ($process.ExitCode -or $buffer.Length -lt 6 -or $buffer.Length -gt 6100000) { throw 'Lokale Sprachsynthese fehlgeschlagen.' }
        return ,$buffer.ToArray()
    } finally { $process.Dispose(); $buffer.Dispose() }
}
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$status = docker inspect --format '{{.HostConfig.NetworkMode}} {{.State.Running}} {{.State.Health.Status}}' betaclaw-sarah
if ($status -ne 'none true healthy') { throw 'Lokale Stimme zuerst mit scripts/avatar/start-sarah.ps1 -Gpu starten.' }
$script = (Resolve-Path "$PSScriptRoot/../../scripts/avatar/windows-voice.ps1").Path

function Write-Utterance([string]$Phrase) {
    if (!$Phrase -or $Phrase.Length -gt 4000 -or $Phrase.Contains([char]0)) {throw '1 bis 4000 Zeichen angeben.'}
    $bytes = [Text.Encoding]::UTF8.GetBytes($Phrase)
    $ref = Invoke-VoiceWorker 'pwsh.exe' @('-NoProfile','-NonInteractive','-File',$script,'de') $bytes
    $packet = [IO.MemoryStream]::new()
    try {
        $packet.Write([BitConverter]::GetBytes($bytes.Length))
        $packet.Write($bytes)
        $packet.Write($ref)
        $speech = Invoke-VoiceWorker 'docker.exe' @('exec','-i','betaclaw-sarah','python','-B','/sarah.py','request') $packet.ToArray()
        $stream = [Console]::OpenStandardOutput()
        if ($Dialog) { $stream.Write([BitConverter]::GetBytes($speech.Length)) }
        $stream.Write($speech)
        $stream.Flush()
    } finally { $packet.Dispose() }
}

if (!$Dialog) {
    Write-Utterance ([Console]::In.ReadToEnd().Trim())
    return
}
[Console]::Error.WriteLine('Satz eingeben und mit Enter absenden. Eine leere Zeile beendet die Vorschau.')
while ($line = [Console]::ReadLine()) {
    if (!$line.Trim()) { break }
    Write-Utterance $line.Trim()
}
