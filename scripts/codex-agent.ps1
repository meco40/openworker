#requires -Version 7.0
# Run a standalone npm CLI, not a second instance of the packaged Desktop core.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$Task,
    [ValidateSet('read-only', 'workspace-write')][string]$Sandbox = 'read-only',
    [string]$Model = 'gpt-6.3-astra'
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Dieser Starter ist nur für Codex unter Windows vorgesehen.' }
$entry = Join-Path $env:APPDATA 'npm/node_modules/@openai/codex/bin/codex.js'
if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) {
    $cli = (Get-Command codex.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $entry = Join-Path (Split-Path -Parent $cli) 'node_modules/@openai/codex/bin/codex.js'
    if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { throw "Codex npm-CLI fehlt neben $cli." }
}
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$child = [Diagnostics.ProcessStartInfo]::new($node)
$child.WorkingDirectory = Split-Path -Parent $PSScriptRoot
$child.UseShellExecute = $false
$child.RedirectStandardInput = $true
$child.StandardInputEncoding = [Text.UTF8Encoding]::new($false)
# Package identity belongs solely to the parent MSIX process. Do not clear the
# permission profile, network policy or sandbox settings, or change the parent.
[void]$child.Environment.Remove('CODEX_WINDOWS_REGISTERED_CORE')
foreach ($item in @($entry, '--ask-for-approval', 'never', 'exec', '--ephemeral', '--color', 'never',
                    '--sandbox', $Sandbox, '--model', $Model, '-c', 'model_reasoning_effort="high"', '-')) {
    $child.ArgumentList.Add($item)
}
$agent = [Diagnostics.Process]::Start($child)
try {
    $agent.StandardInput.WriteLine($Task)
    $agent.StandardInput.Close()
    $agent.WaitForExit()
    exit $agent.ExitCode
} finally {
    $agent.Dispose()
}
