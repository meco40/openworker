param(
    [Parameter(Mandatory)][string]$File,
    [Parameter(Mandatory)][ValidateSet(512,640,1024)][int]$Side,
    [Parameter(Mandatory)][string]$Output,
    [Parameter(Mandatory)][int]$Count
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
. "$PSScriptRoot/asset-safety.ps1"
$File = Resolve-AvatarPath $File -File
$Output = Resolve-AvatarPath $Output
if ((Get-Item -LiteralPath $File).Length -lt $Count*$Side*$Side*3) {throw 'Incomplete RGB file'}
New-Item -ItemType Directory -Path $Output -Force | Out-Null
Invoke-AvatarMedia ffmpeg -v error -y -s "$($Side)x$Side" -pix_fmt rgb24 -framerate 25 -i $File -vf "scale=512:512:flags=lanczos,crop=448:512:32:0,pad=448:540:0:0,setsar=1" '-frames:v' $Count -an -crf 10 -pix_fmt yuv420p "$Output/track.mp4"
node "$PSScriptRoot/track-lam-reference.mjs" "$Output/track.mp4" $Output 288:80:108 --render --flashhead --scan
