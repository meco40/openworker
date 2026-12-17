param(
 [Parameter(Mandatory)][string]$Triptych,
 [Parameter(Mandatory)][string]$OtherPortrait,
 [Parameter(Mandatory)][string]$OutputDirectory
)
$ErrorActionPreference='Stop'
$left=(Resolve-Path -LiteralPath $Triptych).Path
$right=(Resolve-Path -LiteralPath $OtherPortrait).Path
if(Test-Path -LiteralPath $OutputDirectory){throw 'Use a new fixture directory.'}
$root=(New-Item -ItemType Directory -Path $OutputDirectory).FullName
function Seg([string]$name,[int]$frames,[string]$camera,[string]$subjects) {
 $parts=@()
 $last='[0:v]'
 if($subjects.Contains('a')){
  $apos=if($subjects.Contains('r')){'340'}elseif($subjects.Contains('m')){'70'}else{'22'}
  $parts+='[1:v]scale=2172:724,crop=724:724:724:0,scale=350:350[a]'
  $parts+=$last+'[a]overlay=x='+$apos+':y=58[ra]'
  $last='[ra]'
 }
 if($subjects.Contains('b')){
  $bpos=if($subjects.Contains('c')){'289'}else{'300'}
  $parts+='[2:v]scale=390:390,crop=200:310:95:12[b]'
  $parts+=$last+'[b]overlay=x='+$bpos+':y=32[rb]'
  $last='[rb]'
 }
 if($subjects.Contains('o')){
  $parts+=$last+'drawbox=x=113:y=60:w=170:h=245:c=#797B7B:t=fill[ro]'
  $last='[ro]'
 }
 $parts+=$last+'setsar=1[v]'
 & ffmpeg -n -hide_banner -loglevel error -filter_complex_threads 2 -f lavfi -i ('color=c='+$camera+':s=768x480:r=30') -loop 1 -framerate 30 -i $left -loop 1 -framerate 30 -i $right -filter_complex ($parts-join ';') -map '[v]' -frames:v $frames -c:v libvpx-vp9 -b:v 0 -crf 26 -deadline realtime -cpu-used 5 -g 30 -threads 3 -pix_fmt yuv420p -an (Join-Path $root ($name+'.webm'))
 if($LASTEXITCODE -ne 0){throw ('Fixture segment failed: '+$name)}
}
function Clip([string]$name,[string[]]$segments) {
 $manifest=Join-Path $root ($name+'.segments.txt')
 $segments | ForEach-Object {"file '$_.webm'"} | Set-Content -LiteralPath $manifest -Encoding ascii
 & ffmpeg -n -hide_banner -loglevel error -f concat -safe 1 -i $manifest -c copy (Join-Path $root ($name+'.webm'))
 if($LASTEXITCODE -ne 0){throw ('Fixture join failed: '+$name)}
 & ffprobe -v error -show_entries stream=codec_name,width,height,r_frame_rate -show_entries format=duration,size -of default=noprint_wrappers=1 (Join-Path $root ($name+'.webm'))
}
# two-face positions normalized by the 768-pixel image (not an identity classifier):
# A .257 center, B .52 center. B only beyond actual broad new shot starts at 7.2s.
Seg 'a-only-near' 45 '#7F7F7F' 'a'
Seg 'both' 51 '#7F7F7F' 'ab'
Seg 'occluded-a' 33 '#7F7F7F' 'abo'
Seg 'both-after' 87 '#7F7F7F' 'ab'
Seg 'new-b-shot' 81 '#152941' 'bc'
Clip 'two-subject-continuity' @('a-only-near','both','occluded-a','both-after','new-b-shot')
# Same A, abruptly moves right, no other face or full-frame cut; return left repeats.
Seg 'a-left' 63 '#7F7F7F' 'a'
Seg 'a-moderate' 51 '#7F7F7F' 'am'
Seg 'a-right' 69 '#7F7F7F' 'ar'
Clip 'single-subject-abrupt-reframe' @('a-left','a-moderate','a-right','a-left')
