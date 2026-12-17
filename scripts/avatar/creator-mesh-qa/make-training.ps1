param([Parameter(Mandatory)][string]$Triptych,[Parameter(Mandatory)][string]$OutputDirectory)
$ErrorActionPreference='Stop'
$src=(Resolve-Path -LiteralPath $Triptych).Path
if(Test-Path -LiteralPath $OutputDirectory){throw 'Use a new fixture directory.'}
$root=(New-Item -ItemType Directory -Path $OutputDirectory).FullName
function VoiceClip([string]$name,[int]$frequency,[float]$envelope) {
 $audio="aevalsrc=0.16*sin(2*PI*$frequency*t)*(0.60+0.40*sin(2*PI*$envelope*t)):s=48000:d=7.6"
 & ffmpeg -n -hide_banner -loglevel error -loop 1 -framerate 30 -i $src -f lavfi -i $audio -vf 'scale=2172:724,crop=724:724:724:0,scale=480:480,setsar=1' -t 7.6 -c:v libvpx-vp9 -b:v 0 -crf 26 -deadline realtime -cpu-used 5 -g 30 -threads 3 -pix_fmt yuv420p -c:a libopus -b:a 64k (Join-Path $root ($name+'.webm'))
 if($LASTEXITCODE -ne 0){throw ('Fixture segment failed: '+$name)}
 & ffprobe -v error -show_entries stream=codec_name,width,height,r_frame_rate -show_entries format=duration,size -of default=noprint_wrappers=1 (Join-Path $root ($name+'.webm'))
}
VoiceClip 'learning-real-media' 173 2.4
VoiceClip 'holdout-real-media' 211 3.1
