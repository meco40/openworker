param(
    [Parameter(Mandatory)][string]$Rgb,
    [Parameter(Mandatory)][string]$Audio,
    [Parameter(Mandatory)][string]$Output,
    [Parameter(Mandatory)][int]$Frames,
    [int]$StartFrame = 0,
    [ValidateSet(512,640,1024)][int]$Side = 1024
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
. "$PSScriptRoot/asset-safety.ps1"
$Rgb = Resolve-AvatarPath $Rgb -File
$Output = Resolve-AvatarPath $Output
if ($Frames -lt 1 -or $StartFrame -lt 0 -or (Get-Item -LiteralPath $Rgb).Length -lt ($Frames+$StartFrame)*$Side*$Side*3L) {
    throw 'Missing RGB frames'
}
$end = ($Frames / 25.0).ToString('0.00',[cultureinfo]::InvariantCulture)
$offset = ($StartFrame / 25.0).ToString('0.00',[cultureinfo]::InvariantCulture)
Invoke-AvatarMedia ffmpeg -v error -n -pix_fmt rgb24 '-s:v' "$($Side)x$Side" -framerate 25 -ss $offset -i $Rgb -i $Audio -map 0:v:0 -map 1:a:0 -t $end -vf "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1" -colorspace bt709 -color_trc bt709 -color_primaries bt709 '-c:v' libx264 -preset medium -threads 8 -crf 12 '-c:a' aac '-b:a' 192k -ar 48000 -af apad -movflags +faststart $Output
$tracks = (Invoke-AvatarMedia ffprobe -v error -show_entries 'stream=codec_type,width,height,avg_frame_rate,duration,nb_frames' -of json -i $Output | ConvertFrom-Json).streams
if ($tracks.Count -ne 2 -or $tracks[0].width -ne $Side -or $tracks[0].height -ne $Side -or $tracks[0].nb_frames -ne $Frames -or $tracks[0].avg_frame_rate -ne "25/1" -or $tracks[1].codec_type -ne "audio" -or [math]::Abs([double]$tracks[1].duration-$Frames/25.0) -gt 0.025) {
    throw "Invalid output $Output"
}
Invoke-AvatarMedia ffmpeg -v error -xerror -i $Output -f null -
"$Output - $Frames frames, $end s audio"
