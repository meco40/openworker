param(
    [Parameter(Mandatory)][string]$Run,
    [Parameter(Mandatory)][string]$Source,
    [Parameter(Mandatory)][string]$Pro,
    [Parameter(Mandatory)][string]$SourceCrop,
    [Parameter(Mandatory)][string]$ProCrop
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
. "$PSScriptRoot/asset-safety.ps1"
$Run = Resolve-AvatarPath $Run -Tree
$Source = Resolve-AvatarPath $Source -File
$Pro = Resolve-AvatarPath $Pro -File
$aCrop = Get-AvatarCrop $SourceCrop
$cCrop = Get-AvatarCrop $ProCrop
if ((Get-FileHash -LiteralPath $Source).Hash -ne (Get-Content -LiteralPath "$Run/held/sha256.txt")) { throw 'Wrong audio source' }
$codec = @('-c:v','libx264','-threads','6','-crf','12','-pix_fmt','yuv420p','-c:a','aac','-b:a','192k','-movflags','+faststart','-t','14')
foreach ($name in 'personal','base') {
    $file = "$Run/render/$name.rgb"
    if ((Get-Item -LiteralPath $file).Length -ne 336*512*512*3) {throw "Incomplete $name"}
    Invoke-AvatarMedia ffmpeg -y -v error -pix_fmt rgb24 '-s:v' 512x512 -framerate 24 -i $file -i $Source -map 0:v -map 1:a:0 @codec "$Run/$name.mp4"
}
$font = "drawtext=x=(w-text_w)/2"
$panel = "scale=512:512:flags=lanczos,setsar=1,fps=24,pad=520:606:4:4:color=0x101821"
$title = "$($font):fontsize=24:y=529:fontcolor=white"
$sub = "$($font):fontsize=17:y=565:fontcolor=0xB2C7D8"
$a = "[0:v]$aCrop,$panel,$($title):text='Quelle',$($sub):text='Original der Bewegungsprobe'[a]"
$b = "[1:v]$panel,$($title):text='Master  /  persönlich',$($sub):text='Porträt + Bewegung aus dem Original'[b]"
$c = "[2:v]$cCrop,$panel,$($title):text='FlashHead Pro',$($sub):text='Porträt + Ton aus dem Original'[c]"
Invoke-AvatarMedia ffmpeg -v error -y -i $Source -i "$Run/personal.mp4" -i $Pro -filter_complex "$a;$b;$c;[a][b][c]hstack=inputs=3:shortest=1[out]" -map '[out]' -map '0:a:0' @codec "$Run/Vergleich.mp4"
$a = "[0:v]$panel,$($title):text='LivePortrait',$($sub):text='Ohne persönliche Erweiterung'[a]"
$b = "[1:v]$panel,$($title):text='Master',$($sub):text='Mit persönlicher Erweiterung'[b]"
Invoke-AvatarMedia ffmpeg -v error -y -i "$Run/base.mp4" -i "$Run/personal.mp4" -filter_complex "$a;$b;[a][b]hstack=inputs=2:shortest=1[out]" -map '[out]' -map '1:a:0' @codec "$Run/Training.mp4"
foreach ($name in 'personal','base','Vergleich','Training') {
    Invoke-AvatarMedia ffmpeg -v error -xerror -i "$Run/$name.mp4" -f null -
    $tracks = (Invoke-AvatarMedia ffprobe -v error -show_entries 'stream=codec_type,width,height,avg_frame_rate,duration,nb_frames' -of json -i "$Run/$name.mp4" | ConvertFrom-Json).streams
    if ($tracks.Count -ne 2 -or $tracks[0].nb_frames -ne 336 -or $tracks[0].avg_frame_rate -ne '24/1' -or $tracks[1].codec_type -ne 'audio' -or [math]::Abs([double]$tracks[1].duration-14) -gt 0.04) {throw "Invalid export $name"}
    "$name $($tracks[0].width)x$($tracks[0].height) | $($tracks[0].nb_frames) frames | $($tracks[1].duration) s audio"
}
Invoke-AvatarMedia ffmpeg -v error -y -ss 12.08 -i "$Run/Vergleich.mp4" '-frames:v' 1 "$Run/Laecheln.png"
