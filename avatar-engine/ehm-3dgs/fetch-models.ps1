#requires -Version 7.0
# Public archives referenced by Pixel-Talk's GUAVA and EHM-Tracker download scripts.
# No account credentials, implicit license acceptance, extraction or model execution.
[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('guava', 'tracker', 'rvm', 'support', 'all')][string]$Model = 'all',
    [string]$Directory = (Join-Path $PSScriptRoot '../../.local/creator20/models')
)
$ErrorActionPreference = 'Stop'
$archives = @(
    @{ Name = 'guava'; Id = '19_p1FUoJTHfb9t_S2_DpNta4nrwSXabl'; Size = 739089581
        Hash = '6942c9807fd262e59b1f090f5d578b95dd3bddf84461fda118398d61cd254e11' }
    @{ Name = 'tracker'; Id = '1g_4YKQvLSWo8yzYHgNstr91RCD4rne8p'; Size = 6464003133L
        Hash = 'bbe0fc29062e7a8c90e7c46b18ac804cd39dd2e16df752eda8372055cd6a4608' }
    @{ Name = 'rvm'; Size = 14975696; Filename = 'rvm_mobilenetv3_fp32.onnx'
        Url = 'https://github.com/PeterL1n/RobustVideoMatting/releases/download/v1.0.0/rvm_mobilenetv3_fp32.onnx'
        Hash = '88d4531297118f595bf2fd60f6f566aec2e559393802d1f436c380f0cbbd2828' }
    @{ Name = 'support'; Size = 18128371; Filename = 'guava-source.zip'
        Url = 'https://codeload.github.com/Pixel-Talk/GUAVA/zip/356067ad0e68521277f5b3a174944b8ea9a92874'
        Hash = 'cd58f60031288c33037502b38b18d427ac625ef3a52781cde3a73771b8b59902' }
    @{ Name = 'support'; Size = 43262765; Filename = 'tracker-source.zip'
        Url = 'https://codeload.github.com/Pixel-Talk/EHM-Tracker/zip/0b3e90d5df2a428d4c8a2fcf43433a99e2a99fef'
        Hash = '9f3eeb3b46af479510ab2cb4c0ed52d429a6f1c897d131b54a0bb4ecb0208cc3' }
    @{ Name = 'support'; Size = 3001681; Filename = 'dinov2-source.zip'
        Url = 'https://codeload.github.com/facebookresearch/dinov2/zip/7764ea0f912e53c92e82eb78a2a1631e92725fc8'
        Hash = '04276715cddb29d45d05bff3a6fc132224dc27749b279ac98ad2ce4620e20d48' }
    @{ Name = 'support'; Size = 346378731; Filename = 'dinov2_vitb14_pretrain.pth'
        Url = 'https://dl.fbaipublicfiles.com/dinov2/dinov2_vitb14/dinov2_vitb14_pretrain.pth'
        Hash = '0b8b82f85de91b424aded121c7e1dcc2b7bc6d0adeea651bf73a13307fad8c73' }
    @{ Name = 'support'; Size = 102530333; Filename = 'resnet50-0676ba61.pth'
        Url = 'https://download.pytorch.org/models/resnet50-0676ba61.pth'
        Hash = '0676ba61b6795bbe1773cffd859882e5e297624d384b6993f7c9e683e722fb8a' }
    @{ Name = 'support'; Size = 79763; Filename = 'mask2former/config.json'
        Url = 'https://huggingface.co/facebook/mask2former-swin-tiny-coco-instance/resolve/22c4a2f15dc88149b8b8d9f4d42c54431fbd66f6/config.json'
        Hash = '86e17340334de554d19f0ed176ca97ada069b72a40dfc880db6d07043e9a56ec' }
    @{ Name = 'support'; Size = 189998168; Filename = 'mask2former/model.safetensors'
        Url = 'https://huggingface.co/facebook/mask2former-swin-tiny-coco-instance/resolve/22c4a2f15dc88149b8b8d9f4d42c54431fbd66f6/model.safetensors'
        Hash = '3550e8b21381d082c4d12b06a4b7c5f0f4a530125eee4c5f264b1e5f43dfab80' }
)
$root = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Directory)
foreach ($archive in $archives) {
    if ($Model -ne 'all' -and $Model -ne $archive.Name) { continue }
    $name = $archive.Name
    $filename = $archive.Filename ?? "$name.zip"
    $path = Join-Path $root $filename
    if (Test-Path -LiteralPath $path) {
        if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $archive.Hash) {
            throw "$filename hat eine andere Prüfsumme. Die Datei bleibt unverändert."
        }
        Write-Output "$filename bereits vorhanden und geprüft."
        continue
    }
    if (-not $PSCmdlet.ShouldProcess($path, 'Modell herunterladen und prüfen')) { continue }
    $null = [IO.Directory]::CreateDirectory((Split-Path -Parent $path))
    $temporary = "$path.$([Guid]::NewGuid().ToString('N')).part"
    $client = [Net.Http.HttpClient]::new()
    $client.Timeout = [TimeSpan]::FromMinutes(90)
    try {
        $url = $archive.Url ?? "https://drive.usercontent.google.com/download?id=$($archive.Id)&export=download&confirm=t"
        $response = $client.GetAsync($url, [Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
        $null = $response.EnsureSuccessStatusCode()
        $headers = $response.Content.Headers
        if ($headers.ContentType.MediaType -eq 'text/html' -or
            ($null -ne $headers.ContentLength -and $headers.ContentLength -ne $archive.Size)) {
            throw "Keine passende Binärdatei für $name vom Anbieter erhalten."
        }
        $inputStream = $response.Content.ReadAsStream()
        $outputStream = [IO.File]::Open($temporary, 'CreateNew', 'Write', 'Read')
        try {
            $buffer = [byte[]]::new(1MB)
            while (($count = $inputStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
                if ($outputStream.Position + $count -gt $archive.Size) { throw 'Dateigröße überschritten.' }
                $outputStream.Write($buffer, 0, $count)
            }
        } finally {
            $outputStream.Dispose()
            $inputStream.Dispose()
        }
        if ((Get-Item -LiteralPath $temporary).Length -ne $archive.Size -or
            (Get-FileHash -LiteralPath $temporary -Algorithm SHA256).Hash -ne $archive.Hash) {
            throw "Prüfsumme für $name stimmt nicht überein."
        }
        [IO.File]::Move($temporary, $path, $false)
        Write-Output "$filename SHA-256 geprüft."
    } finally {
        $client.Dispose()
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
    }
}
if ($Model -eq 'all') {
    & (Join-Path $PSScriptRoot 'fetch-vision.ps1') -Directory $root -WhatIf:$WhatIfPreference
}
