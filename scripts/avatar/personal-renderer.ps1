# Offline only. Pre-provision LP at the pinned commit and the four .pth files in Run.
# -Training is a JSON array of three {video,landmarks,crop,trackCrop} rows.
# Paths are relative to that JSON file. Both crops are size:x:y in source pixels.
param(
    [Parameter(Mandatory)][ValidateSet("prepare","train","extract","render","export")][string]$Stage,
    [Parameter(Mandatory)][string]$Run,
    [string]$Training, [string]$Portrait, [string]$PortraitCrop,
    [string]$Source, [string]$SourceCrop, [string]$Pro, [string]$ProCrop
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
. "$PSScriptRoot/asset-safety.ps1"
$base = Resolve-AvatarPath $Run -Tree
if ($Stage -eq 'export') {
    & "$PSScriptRoot/export-personal-renderer.ps1" -Run $base -Source $Source -Pro $Pro -SourceCrop $SourceCrop -ProCrop $ProCrop
    return
}
$commit = "9b294b3d0536135442ea73cb01e6cb3ca7029dd3"
if (![IO.Directory]::Exists("$base/LP/.git") -or (git -C "$base/LP" rev-parse HEAD) -ne $commit) {
    throw "Provide a trusted local LivePortrait checkout (LP) at $commit."
}
$hashes = @{
    appearance_feature_extractor='5279BB8654293DBDF327030B397F107237DD9212FB11DD75B83DFB635211CEB5'
    motion_extractor='251E6A94AD667A1D0C69526D292677165110EF7F0CF0F6D199F0E414E8AA0CA5'
    spade_generator='4780AFC7909A9F84E24C01D73B31A555EF651521A1FE3B2429BD04534D992AEE'
    warping_module='2F61A6F265FE344F14132364859A78BDBBC2068577170693DA57FB96D636E282'
}
foreach ($n in $hashes.Keys) {
    $p = if ($Stage -eq 'prepare') { "$base/$n.pth" } else { "$base/models/$n.pth" }
    if ((Get-FileHash -LiteralPath $p).Hash -ne $hashes[$n]) { throw "Invalid weights $n" }
}
if ($Stage -eq 'prepare') {
    $Training = Resolve-AvatarPath $Training -File
    $folder = Split-Path -LiteralPath $Training
    $rows = Get-Content -LiteralPath $Training -Raw | ConvertFrom-Json -NoEnumerate
    if ($rows -isnot [array] -or $rows.Count -ne 3) { throw 'Expected three training clips.' }
    $Source = Resolve-AvatarPath $Source -File
    $Portrait = Resolve-AvatarPath $Portrait -File
    $held = Get-AvatarCrop $SourceCrop
    $face = Get-AvatarCrop $PortraitCrop
    $manifest = foreach ($i in 1..3) {
        $row = $rows[$i-1]
        foreach ($name in $row.video,$row.landmarks) {
            if ($name -isnot [string] -or $name -notmatch '\A[^/\\:]+\z' -or $name -in '.','..') { throw 'Use plain filenames.' }
        }
        $video = Resolve-AvatarPath "$folder/$($row.video)" -File
        $null = Resolve-AvatarPath "$folder/$($row.landmarks)" -File
        $null = Get-AvatarCrop $row.crop
        $null = Get-AvatarCrop $row.trackCrop
        [pscustomobject]@{id=$i;sha256=(Get-FileHash -LiteralPath $video).Hash;crop=$row.crop;trackCrop=$row.trackCrop}
    }
    $hash = (Get-FileHash -LiteralPath $Source).Hash
    if (($manifest.sha256 + $hash | Sort-Object -Unique).Count -ne 4) { throw 'Duplicate clip' }
    foreach ($d in 'train','held','render','models','fit','controls') {
        New-Item -ItemType Directory -Path "$base/$d" | Out-Null
    }
    foreach ($n in $hashes.Keys) { Copy-Item -LiteralPath "$base/$n.pth" -Destination "$base/models" }
    foreach ($i in 1..3) {
        $row = $rows[$i-1]
        $crop = Get-AvatarCrop $row.crop
        Invoke-AvatarMedia ffmpeg -v error -n -i "$folder/$($row.video)" -vf "$crop,scale=512:512:flags=lanczos" -an -pix_fmt rgb24 -f rawvideo "$base/train/$i.rgb"
        Copy-Item -LiteralPath "$folder/$($row.landmarks)" -Destination "$base/train/$i.json"
    }
    $manifest | ConvertTo-Json | Set-Content -LiteralPath "$base/train/split.json"
    $hash | Set-Content -LiteralPath "$base/held/sha256.txt"
    Invoke-AvatarMedia ffmpeg -v error -n -i $Source -vf "$held,scale=512:512:flags=lanczos" -an -pix_fmt rgb24 -f rawvideo "$base/held/4.rgb"
    Invoke-AvatarMedia ffmpeg -v error -n -i $Portrait -vf "$face,scale=512:512:flags=lanczos" '-frames:v' 1 "$base/models/portrait.png"
    return
}
$mounts = @("LP","models")
$dest = switch ($Stage) {
    train { $mounts += 'train'; 'fit' }
    extract { $mounts += 'held'; 'controls' }
    render { $mounts += 'controls','fit'; 'render' }
}
$runner = Resolve-AvatarPath "$PSScriptRoot/personal_renderer.py" -File
foreach ($d in $mounts + $dest) {
    if (![IO.Directory]::Exists("$base/$d")) { throw "Missing mount $d" }
}
$argsDocker = @('run','--pull=never','--rm','--network','none','--gpus','all','--shm-size=1g',
    '-v',"${runner}:/runner.py:ro",'-v',"$base/$($dest):/out")
foreach ($d in $mounts) { $argsDocker += @('-v',"$base/$($d):/$($d):ro") }
docker @argsDocker pytorch/pytorch:2.7.1-cuda12.8-cudnn9-devel python -Bu /runner.py $Stage | Tee-Object -LiteralPath "$base/$Stage.log"
