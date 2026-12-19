#requires -Version 7.0
# Public training weights only. Use -WhatIf to inspect missing files offline.
[CmdletBinding(SupportsShouldProcess)]
param(
    [string]$Directory = (Join-Path $PSScriptRoot '../../.local/creator20/ready/hub/checkpoints')
)
$ErrorActionPreference = 'Stop'
$weights = @(
    @{ Name = 'vgg16-397923af.pth'; Size = 553433881
        Url = 'https://download.pytorch.org/models/vgg16-397923af.pth'
        Hash = '397923af8e79cdbb6a7127f12361acd7a2f83e06b05044ddf496e83de57a5bf0' }
    @{ Name = 'lpips-vgg-v0.1.pth'; Size = 7289
        Url = 'https://raw.githubusercontent.com/richzhang/PerceptualSimilarity/082bb24f84c091ea94de2867d34c4544f68e0963/lpips/weights/v0.1/vgg.pth'
        Hash = 'a78928a0af1e5f0fcb1f3b9e8f8c3a2a5a3de244d830ad5c1feddc79b8432868' }
)

function Assert-VisionWeight($Path, $Weight) {
    if ((Get-Item -LiteralPath $Path).Length -ne $Weight.Size -or
        (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Weight.Hash) {
        throw "Größe oder SHA-256 für $($Weight.Name) stimmt nicht. Bestehende Dateien bleiben unverändert."
    }
}

$root = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Directory)
foreach ($weight in $weights) {
    $path = Join-Path $root $weight.Name
    if (Test-Path -LiteralPath $path) {
        Assert-VisionWeight $path $weight
        Write-Output "$($weight.Name) bereits vorhanden und geprüft."
        continue
    }
    if (-not $PSCmdlet.ShouldProcess($path, 'Trainingsgewicht herunterladen und prüfen')) { continue }
    $null = [IO.Directory]::CreateDirectory($root)
    $temporary = "$path.$([Guid]::NewGuid().ToString('N')).part"
    $client = [Net.Http.HttpClient]::new()
    try {
        $response = $client.GetAsync($weight.Url, [Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
        $null = $response.EnsureSuccessStatusCode()
        $source = $response.Content.ReadAsStream()
        $file = [IO.File]::Open($temporary, 'CreateNew', 'Write', 'None')
        try {
            $buffer = [byte[]]::new(1MB)
            while (($count = $source.Read($buffer, 0, $buffer.Length)) -gt 0) {
                if ($file.Position + $count -gt $weight.Size) { throw "Dateigröße für $($weight.Name) überschritten." }
                $file.Write($buffer, 0, $count)
            }
        } finally {
            $file.Dispose()
            $source.Dispose()
        }
        Assert-VisionWeight $temporary $weight
        [IO.File]::Move($temporary, $path, $false)
        Write-Output "$($weight.Name) SHA-256 geprüft."
    } finally {
        $client.Dispose()
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
    }
}
