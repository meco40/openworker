# PowerShell 7. Build the torso material. Downloads only on explicit request.
param(
    [Parameter(Mandatory)][string]$Run,
    [Parameter(Mandatory)][string]$Photo,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$PhotoSha256,
    [Parameter(Mandatory)][ValidatePattern('^[1-9][0-9]{0,4}:[1-9][0-9]{0,4}:[0-9]{1,5}:[0-9]{1,5}$')][string]$Crop,
    [switch]$FetchRuntime
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
. "$PSScriptRoot/asset-safety.ps1"
$root = Resolve-AvatarPath $Run
$out = Resolve-AvatarPath "$root/result" -Tree
$Photo = Resolve-AvatarPath $Photo -File
if ((Get-FileHash -LiteralPath $Photo).Hash -ne $PhotoSha256) { throw 'Unexpected reference portrait.' }
Invoke-AvatarMedia ffmpeg -v error -y -i $Photo -vf "crop=$Crop,scale=1024:742:flags=lanczos" -pix_fmt rgba -f rawvideo "$out/bust.rgba"
if (!$FetchRuntime) { return }
function Get-VerifiedAsset($url, $destination, $algorithm, $digest) {
    $destination = Resolve-AvatarPath $destination
    if (!(Test-Path -LiteralPath $destination)) {
        curl.exe -fsSL --retry 2 -o $destination $url
    }
    if ((Get-FileHash -LiteralPath $destination -Algorithm $algorithm).Hash -ne $digest) {
        throw "Unexpected checksum for $destination"
    }
}
$base = 'https://huggingface.co/myned-ai/wav2arkit_cpu/resolve/48b7d27a147d4dfcce4c8225b11209ce4cd76e05'
Get-VerifiedAsset "$base/wav2arkit_cpu.onnx" "$out/wav2arkit_cpu.onnx" SHA256 'cdecbfad3915dd20b2f0718942d0b8894b2ee11edcc5a9a9da45d29a46af2ed9'
Get-VerifiedAsset "$base/wav2arkit_cpu.onnx.data" "$out/wav2arkit_cpu.onnx.data" SHA256 'c0f0364673c6e50be126b193e2b56809c16ac6bee4805aea9b8251ce53429bf8'
Get-VerifiedAsset 'https://registry.npmjs.org/onnxruntime-web/-/onnxruntime-web-1.31.1.tgz' "$root/ort.tgz" SHA512 'E46787F9B590F87C4CD74CFB7AB1A5B16AABCABC0C6D2BE6FF5B6422C2934F8F20D1F235F555D5542E37E6DE2DED5B0F75241E4BB366B993D7AD0EF793CD9447'
tar.exe -xf "$root/ort.tgz" -C $out --strip-components=2 package/dist/ort.webgpu.min.mjs package/dist/ort.wasm.min.mjs package/dist/ort-wasm-simd-threaded.asyncify.mjs package/dist/ort-wasm-simd-threaded.asyncify.wasm package/dist/ort-wasm-simd-threaded.mjs package/dist/ort-wasm-simd-threaded.wasm
