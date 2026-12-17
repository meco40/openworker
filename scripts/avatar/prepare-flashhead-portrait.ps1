# Keep inputs and output outside public/. Stage is width:height:x:y, face is size:x:y.
param(
    [Parameter(Mandatory)][string]$Run,
    [Parameter(Mandatory)][string]$Photo,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$PhotoSha256,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$BaseSha256,
    [Parameter(Mandatory)][ValidatePattern('^[1-9][0-9]{0,4}:[1-9][0-9]{0,4}:[0-9]{1,5}:[0-9]{1,5}$')][string]$StageCrop,
    [Parameter(Mandatory)][string]$FaceCrop
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
. "$PSScriptRoot/asset-safety.ps1"
$Photo = Resolve-AvatarPath $Photo -File
$base = Resolve-AvatarPath "$Run/input.png" -File
if ((Get-FileHash -LiteralPath $Photo).Hash -ne $PhotoSha256 -or
    (Get-FileHash -LiteralPath $base).Hash -ne $BaseSha256) { throw 'Unexpected portrait.' }
$face = Get-AvatarCrop $FaceCrop
$width, $height, $null = $StageCrop.Split(':')
$pad = [int]$width - [int]$height
if ($pad -lt 0 -or $pad -ge [int]$height) { throw 'Invalid stage dimensions.' }
$stage = "format=rgb24,crop=$StageCrop"
if ($pad) { $stage += ",pad=iw:iw:0:$pad,fillborders=top=$($pad):mode=smear" }
$output = Resolve-AvatarPath "$Run/portrait6"
New-Item -ItemType Directory -Force -Path $output | Out-Null
Invoke-AvatarMedia ffmpeg -v error -y -i $Photo -vf "$stage,scale=1024:1024:flags=lanczos" '-frames:v' 1 "$output/portrait.png"
Invoke-AvatarMedia ffmpeg -v error -y -i $Photo -vf "format=rgb24,$face,scale=512:512:flags=lanczos" '-frames:v' 1 "$output/face.png"
