param(
  [Parameter(Mandatory)][string]$Triptych,
  [Parameter(Mandatory)][string]$Provenance,
  [string]$OutputDirectory = '.local/creator-mesh-fixtures'
)
$ErrorActionPreference='Stop'
$src = (Resolve-Path -LiteralPath $Triptych).Path
& ffprobe -v error -show_entries stream=width,height -of default=noprint_wrappers=1 $src
if ($LASTEXITCODE -ne 0) { throw 'Triptych is not a readable image.' }
if (Test-Path -LiteralPath $OutputDirectory) {
  throw 'Use an unused output directory; this script does not overwrite fixtures.'
}
$root = (New-Item -ItemType Directory -Path $OutputDirectory).FullName
function Build-Clip([string]$name, [int]$tailFrames, [bool]$pan) {
$dest = Join-Path $root $name
# Normalize equal-sized columns before cropping. Known yaw and absolute camera framing
# remain sourced from the supplied image, not invented by MediaPipe.
$tailCrop = 'crop=724:724:724:0'
if($pan){
  $tailCrop = "crop=650:650:'761+33*sin(n*PI/90)':'37+19*sin(n*PI/130)'"
}
$graphs=@(
  '[0:v]scale=2172:724,setsar=1,split=7[a][b][c][d][e][f][g]',
  '[a]crop=724:724:724:0,scale=384:384,trim=end_frame=60,setpts=PTS-STARTPTS[v0]',
  '[b]crop=724:724:724:0,scale=384:384,drawbox=x=0:y=0:w=iw:h=ih:c=#202020:t=fill,trim=end_frame=6,setpts=PTS-STARTPTS[v1]',
  '[c]crop=724:724:724:0,scale=384:384,trim=end_frame=54,setpts=PTS-STARTPTS[v2]',
  '[d]crop=724:724:724:0,scale=384:384,drawbox=x=0:y=0:w=iw:h=ih:c=#202020:t=fill,trim=end_frame=30,setpts=PTS-STARTPTS[v3]',
  '[e]crop=724:724:0:0,scale=384:384,trim=end_frame=54,setpts=PTS-STARTPTS[v4]',
  '[f]crop=724:724:1448:0,scale=384:384,trim=end_frame=54,setpts=PTS-STARTPTS[v5]',
  ('[g]'+$tailCrop+',scale=384:384,trim=end_frame='+$tailFrames+',setpts=PTS-STARTPTS[v6]'),
  '[v0][v1][v2][v3][v4][v5][v6]concat=n=7:v=1:a=0[v]'
)
& ffmpeg -n -hide_banner -loglevel error -loop 1 -framerate 30 -i $src -filter_complex_threads 2 -filter_complex ($graphs -join ';') -map '[v]' -c:v libvpx-vp9 -b:v 0 -crf 26 -deadline realtime -cpu-used 5 -g 30 -threads 3 -pix_fmt yuv420p -an $dest
if($LASTEXITCODE -ne 0){throw 'Fixture encode failed'}
& ffprobe -v error -show_entries stream=codec_name,width,height,r_frame_rate -show_entries format=duration,size -of default=noprint_wrappers=1 $dest

}
Build-Clip 'synthetic-tracker.webm' 78 $false
Build-Clip 'synthetic-tracker-motion.webm' 882 $true
& ffmpeg -n -hide_banner -loglevel error -f lavfi -i 'color=c=0x202020:s=384x384:r=30' -t 7 -c:v libvpx-vp9 -b:v 0 -crf 28 -deadline realtime -cpu-used 5 -threads 3 -pix_fmt yuv420p -an (Join-Path $root 'no-face.webm')
if ($LASTEXITCODE -ne 0) { throw 'Empty control encode failed.' }
# Inert stand-in for the app's personal default portrait; it is never used to
# draw conclusions about face recognition or the appearance of the real Avatar.
foreach ($size in @('1024x1024','176x2112','1484x1842')) {
  & ffmpeg -n -hide_banner -loglevel error -f lavfi -i ("color=c=0x5D606D:s="+$size) -frames:v 1 -q:v 5 -threads 1 -update 1 (Join-Path $root ($size+'.jpg'))
  if ($LASTEXITCODE -ne 0) { throw ('Neutral placeholder encode failed: '+$size) }
}
@{
  provenance = $Provenance
  triptychSha256 = (Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash
  codec='VP9'; fps=30; width=384; height=384
  ffmpeg=(& ffmpeg -hide_banner -version | Select-Object -First 1)
  fixtureFiles=@(Get-ChildItem -LiteralPath $root -File | Get-FileHash -Algorithm SHA256 | ForEach-Object { @{file=(Split-Path -Leaf $_.Path);sha256=$_.Hash} })
} | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $root 'manifest.json') -Encoding utf8NoBOM
