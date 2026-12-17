param([switch]$Gpu)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
. "$PSScriptRoot/asset-safety.ps1"
$revision = '3cadd1ee6394adea1bd021217a0e650ede09a323'
$files = [ordered]@{
    'LICENSE' = '0d944a9110fed9a9602d60e0423a272903e7bd21ab060490774efc77c2275e9f'
    'onnx/tts.json' = '42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09'
    'onnx/unicode_indexer.json' = '9bf7346e43883a81f8645c81224f786d43c5b57f3641f6e7671a7d6c493cb24f'
    'onnx/duration_predictor.onnx' = 'c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db'
    'onnx/text_encoder.onnx' = 'c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff'
    'onnx/vector_estimator.onnx' = '883ac868ea0275ef0e991524dc64f16b3c0376efd7c320af6b53f5b780d7c61c'
    'onnx/vocoder.onnx' = '085de76dd8e8d5836d6ca66826601f615939218f90e519f70ee8a36ed2a4c4ba'
    'voice_styles/F1.json' = 'bbdec6ee00231c2c742ad05483df5334cab3b52fda3ba38e6a07059c4563dbc2'
}
Push-Location (Join-Path $PSScriptRoot '../..')
try {
    $null = Resolve-AvatarPath "$PSScriptRoot/sarah.py" -File
    $model = Resolve-AvatarPath '.local/lam-test/sarah/supertonic-3'
    foreach ($key in $files.Keys) {
        $target = Resolve-AvatarPath "$model/$key"
        if (!(Test-Path -LiteralPath $target)) {
            $null = Resolve-AvatarPath "$target.part"
            New-Item -ItemType Directory -Force (Split-Path $target) | Out-Null
            curl.exe -fsSL --retry 2 -o "$target.part" "https://huggingface.co/Supertone/supertonic-3/resolve/$revision/$key"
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
