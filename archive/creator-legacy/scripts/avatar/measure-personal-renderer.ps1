# Reuse the repository's offline face tracker. All values are normalized to 96 iris units.
param(
    [Parameter(Mandatory)][string]$Run,
    [Parameter(Mandatory)][string]$Source,
    [Parameter(Mandatory)][string]$ProMarks,
    [Parameter(Mandatory)][string]$SourceCrop
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
. "$PSScriptRoot/asset-safety.ps1"
$Run = Resolve-AvatarPath $Run -Tree
$ProMarks = Resolve-AvatarPath $ProMarks -File
function Get-LandmarkDistance($xyz, [int]$a, [int]$b) {
    $dx = $xyz[3*$a] - $xyz[3*$b]
    $dy = $xyz[3*$a+1] - $xyz[3*$b+1]
    [math]::Sqrt($dx*$dx + $dy*$dy)
}
function Read-MotionTrack($marks, [int]$fps) {
    $rows = Get-Content -LiteralPath $marks -Raw | ConvertFrom-Json
    if ($rows.Count -ne 14*$fps) {throw 'Expected 14 seconds'}
    foreach ($row in $rows) {
        $p = $row.xyz
        if ($p.Count -ne 1434) {throw 'Incomplete mesh'}
        $ratio = 96/(Get-LandmarkDistance $p 468 473)
        [pscustomobject]@{
            time = $row.ptsUs / 1000000
            gap = $ratio * (Get-LandmarkDistance $p 13 14)
            width = $ratio * (Get-LandmarkDistance $p 61 291)
            lids = $ratio * ((Get-LandmarkDistance $p 159 145)+(Get-LandmarkDistance $p 386 374))/2
        }
    }
}
$tracks = @{}
foreach ($name in 'original','personal','base') {
    $file = "$Run/$name.mp4"
    $crop = ""
    if ($name -eq "original") {
        $file = $Source
        $crop = "$(Get-AvatarCrop $SourceCrop),"
    }
    Invoke-AvatarMedia ffmpeg -v error -y -i $file -vf "$($crop)scale=352:352,pad=448:540:48:78,setsar=1" -an -crf 10 -pix_fmt yuv420p "$Run/$name-track.mp4"
    node "$PSScriptRoot/track-portrait-reference.mjs" "$Run/$name-track.mp4" "$Run/$name" 288:80:108 --render --scan
    $tracks[$name] = @(Read-MotionTrack "$Run/$name/landmarks.json" 24)
}
$tracks.pro = @(Read-MotionTrack $ProMarks 25)
$summary = foreach ($name in 'original','personal','base','pro') {
    $track = $tracks[$name]
    $fps = $track.Count/14
    $smile = $track | Where-Object { $_.time -ge 11.6 -and $_.time -lt 12.6 }
    $values = [ordered]@{name=$name;frames=$track.Count}
    foreach ($key in 'gap','width','lids') {
        $errors = foreach ($r in $tracks.original) {
            $j = [math]::Min($track.Count-1,[int][math]::Round($r.time*$fps))
            [math]::Abs($r.$key - $track[$j].$key)
        }
        $values["$($key)MAE"] = [math]::Round(($errors | Measure-Object -Average).Average,2)
        $values["$($key)Smile"] = [math]::Round(($smile | Measure-Object -Property $key -Average).Average,2)
    }
    [pscustomobject]$values
}
$summary | ConvertTo-Json | Set-Content -LiteralPath "$Run/motion-report.json"
$summary | Format-Table
