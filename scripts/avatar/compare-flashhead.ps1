param(
    [Parameter(Mandatory)][string]$Run,
    [Parameter(Mandatory)][string]$Original,
    [Parameter(Mandatory)][ValidatePattern('^[0-9]{1,4}:[0-9]{1,4}$')][string]$Offset
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
. "$PSScriptRoot/asset-safety.ps1"
# Display identical points in the source motion for the texture comparison.
$label = "drawtext=x=(w-text_w)/2:fontsize=24:y=722:fontcolor=white"
$matte = "setsar=1,pad=648:770:4:4:color=0x101821"
$a = "[0:v]crop=320:352:$Offset,scale=640:704:flags=lanczos,$matte,$($label):text='FlashHead Pro   /   Original'[a]"
$x, $y = $Offset.Split(':')
$b = "[1:v]crop=640:704:$(2*[int]$x):$(2*[int]$y),$matte,$($label):text='FlashHead Pro   /   Details und Augen'[b]"
Invoke-AvatarMedia ffmpeg -v error -n -pix_fmt rgb24 '-s:v' 512x512 -framerate 25 -ss 0.08 -i $Original -i "$Run/FlashHead-Pro-HD.mp4" -filter_complex "$a;$b;[a][b]hstack=inputs=2:shortest=1[out]" -map '[out]' -map '1:a:0' -t 14 '-c:v' libx264 -threads 8 -crf 12 -pix_fmt yuv420p '-c:a' copy -movflags +faststart "$Run/Vergleich.mp4"
Invoke-AvatarMedia ffmpeg -v error -xerror -i "$Run/Vergleich.mp4" -f null -
Invoke-AvatarMedia ffmpeg -v error -n -ss 12.44 -i "$Run/Vergleich.mp4" '-frames:v' 1 "$Run/Details.png"
