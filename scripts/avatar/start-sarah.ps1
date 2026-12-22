param([switch]$Gpu)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
. "$PSScriptRoot/asset-safety.ps1"
# Download missing files of one pinned Hugging Face revision and verify every file hash.
function Sync-VoiceModel([string]$Repo, [string]$Revision, [string]$HashFile, [string]$Model) {
    $files = @{}
    foreach ($line in Get-Content "$PSScriptRoot/$HashFile") {
        $hash, $key = $line -split '  ', 2
        $files[$key] = $hash
    }
    foreach ($key in $files.Keys) {
        $target = Resolve-AvatarPath "$Model/$key"
        if (!(Test-Path -LiteralPath $target)) {
            $null = Resolve-AvatarPath "$target.part"
            New-Item -ItemType Directory -Force (Split-Path $target) | Out-Null
            curl.exe -fsSL --retry 2 -o "$target.part" "https://huggingface.co/$Repo/resolve/$Revision/$key"
            if ((Get-FileHash -LiteralPath "$target.part").Hash -ne $files[$key]) { throw "Download fehlerhaft: $key" }
            Move-Item -LiteralPath "$target.part" -Destination $target
        }
        if ((Get-FileHash -LiteralPath $target).Hash -ne $files[$key]) { throw "Abweichende Modelldatei: $key" }
    }
    $null = Resolve-AvatarPath $Model -Tree
}
Push-Location (Join-Path $PSScriptRoot '../..')
try {
    $null = Resolve-AvatarPath "$PSScriptRoot/sarah.py" -File
    Sync-VoiceModel 'SebastianBodza/Kartoffel-TinyVoca-v0.4' '951ac56bb006e0b549ef8c0e214736c2d6c1a023' 'tinyvoca.sha256' '.local/lam-test/sarah/tinyvoca-v0.4'
    if ($Gpu) {
        Sync-VoiceModel 'Qwen/Qwen3-TTS-12Hz-0.6B-Base' '5d83992436eae1d760afd27aff78a71d676296fc' 'qwen3tts.sha256' '.local/lam-test/sarah/qwen3-tts-0.6b-base'
        # Nicole's reference clip comes from the Take1 recordings and is never downloaded.
        foreach ($file in 'ref.wav', 'ref.txt') {
            $null = Resolve-AvatarPath ".local/lam-test/sarah/nicole/$file" -File
        }
    }
    $options = @('-p','betaclaw-speech','-f','docker-compose.sarah.yml')
    if ($Gpu) { $options += @('-f','docker-compose.sarah-gpu.yml') }
    docker compose @options up -d --build --wait --wait-timeout 180
} finally {
    Pop-Location
}
