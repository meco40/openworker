# Use an existing offline container mounted at /data. Eyes are x1:y1:x2:y2 in the reference.
param(
    [Parameter(Mandatory)][string]$Run,
    [Parameter(Mandatory)][string]$Source,
    [Parameter(Mandatory)][string]$Reference,
    [Parameter(Mandatory)][ValidatePattern('^(?:[0-9]{1,4}(?:\.[0-9]+)?:){3}[0-9]{1,4}(?:\.[0-9]+)?\z')][string]$Eyes,
    [Parameter(Mandatory)][string]$Audio,
    [int]$Seed=42,
    [string]$Name=("clip-"+(Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
. "$PSScriptRoot/asset-safety.ps1"
if ($Name -notmatch '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$') { throw 'Use a short alphanumeric folder name' }
$container = 'master-flashhead-01'
$root = Resolve-AvatarPath $Run -Tree
$Audio = Resolve-AvatarPath $Audio -File
$Source = Resolve-AvatarPath $Source -File
$Reference = Resolve-AvatarPath $Reference -File
$dir = "$root/pro-motion/$Name"
$target = "/data/pro-motion/$Name"
$info = (docker inspect $container | ConvertFrom-Json)[0]
if (!($info.Mounts | Where-Object { $_.Destination -eq '/data' -and $_.Source -eq $root })) {
    throw 'Expected the existing FlashHead workspace mount'
}
New-Item -ItemType Directory -Path $dir | Out-Null
foreach ($script in 'flashhead_pro.py','flashhead_details.py','flashhead_iris.py') {
    Copy-Item -LiteralPath (Resolve-AvatarPath "$PSScriptRoot/$script" -File) -Destination $dir
}
Copy-Item -LiteralPath $Source -Destination "$dir/source.png"
Copy-Item -LiteralPath $Reference -Destination "$dir/ref.png"
Invoke-AvatarMedia ffmpeg -n -v error -i $Audio -map 0:a:0 -ar 16000 -ac 1 '-c:a' pcm_s16le "$dir/speech.wav"
$seconds = [double](Invoke-AvatarMedia ffprobe -v error -show_entries 'stream=duration' -of csv=p=0 -i "$dir/speech.wav")
$frames = [int][math]::Ceiling($seconds * 25)
if ($frames -lt 1 -or $frames -gt 480) { throw 'The local tracker supports up to 19.2 s per clip' }
if ((Get-Item -LiteralPath $dir).PSDrive.Free -lt ($frames * 8000000L + 512MB)) { throw 'Insufficient space for intermediate frames' }
try {
    if (!$info.State.Running) { docker start $container | Out-Null }
    docker exec -e HF_HUB_OFFLINE=1 -e FLASHHEAD_LOSSY_ACCEL=0 -w /data/src $container python -Bu "$target/flashhead_pro.py" --source "$target/source.png" --out $target --seed $Seed "$target/speech.wav" | Tee-Object -LiteralPath "$dir/inference.log"
    & "$PSScriptRoot/measure-flashhead.ps1" "$dir/speech.rgb" 512 "$dir/marks" $frames
    docker exec -w $target $container python -Bu flashhead_details.py speech.rgb details.rgb --source source.png --ref ref.png --count $frames
    docker exec -w $target $container python -Bu flashhead_iris.py details.rgb marks/landmarks.json final.rgb --ref ref.png --eyes $Eyes
    & "$PSScriptRoot/export-flashhead.ps1" "$dir/final.rgb" $Audio "$dir/FlashHead-Pro.mp4" $frames
} finally {
    if (!$info.State.Running) { docker stop $container | Out-Null }
}
