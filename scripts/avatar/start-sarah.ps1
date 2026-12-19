param([switch]$Gpu)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
. "$PSScriptRoot/asset-safety.ps1"
$revision = '951ac56bb006e0b549ef8c0e214736c2d6c1a023'
$files = @{}
foreach ($line in Get-Content "$PSScriptRoot/tinyvoca.sha256") {
    $hash, $key = $line -split '  ', 2
    $files[$key] = $hash
}
Push-Location (Join-Path $PSScriptRoot '../..')
try {
    $null = Resolve-AvatarPath "$PSScriptRoot/sarah.py" -File
    $model = Resolve-AvatarPath '.local/lam-test/sarah/tinyvoca-v0.4'
    foreach ($key in $files.Keys) {
        $target = Resolve-AvatarPath "$model/$key"
        if (!(Test-Path -LiteralPath $target)) {
            $null = Resolve-AvatarPath "$target.part"
            New-Item -ItemType Directory -Force (Split-Path $target) | Out-Null
            curl.exe -fsSL --retry 2 -o "$target.part" "https://huggingface.co/SebastianBodza/Kartoffel-TinyVoca-v0.4/resolve/$revision/$key"
            if ((Get-FileHash -LiteralPath "$target.part").Hash -ne $files[$key]) { throw "Download fehlerhaft: $key" }
            Move-Item -LiteralPath "$target.part" -Destination $target
        }
        if ((Get-FileHash -LiteralPath $target).Hash -ne $files[$key]) { throw "Abweichende Modelldatei: $key" }
    }
    $null = Resolve-AvatarPath $model -Tree
    $options = @('-p','betaclaw-speech','-f','docker-compose.sarah.yml')
    if ($Gpu) { $options += @('-f','docker-compose.sarah-gpu.yml') }
    docker compose @options up -d --build --wait --wait-timeout 180
} finally {
    Pop-Location
}
