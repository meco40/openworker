#requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position=0)]
    [ValidateSet('build','cache','predict','calibrate','fit','overlay','bridge','overfit','pack','test')]
    [string]$Action,
    [string]$Capture,
    [string]$Receipt,
    [string]$Models = (Join-Path $PSScriptRoot '../../.local/creator20/gnm-models'),
    [string]$Run,
    [ValidateSet('front','left45','right45','portrait_34','smile_teeth','frown','speech','turns','idle_expr','holdout')]
    [string[]]$Roles,
    [string]$Tracks,
    [string]$Masks,
    [ValidateRange(1,64)][int]$Threads = 8,
    [switch]$Cpu
)
$ErrorActionPreference = 'Stop'
$image = 'betaclaw-gnm:tracker'
if ($Action -eq 'build') {
    docker build --tag $image -f (Join-Path $PSScriptRoot 'Dockerfile.gnm-tracker') $PSScriptRoot
    exit $LASTEXITCODE
}
if ($Action -eq 'cache') {
    python -B (Join-Path $PSScriptRoot 'model_cache.py') $Models --download
    exit $LASTEXITCODE
}
$options = @('run','--rm','--pull','never','--network','none','--read-only','--cap-drop','ALL',
    '--security-opt','no-new-privileges','--user','65532:65532','-e','USER=worker',
    '-e','OPENBLAS_NUM_THREADS=2','--pids-limit','1024','--tmpfs','/tmp:rw,nosuid,nodev,size=2g')
if (!$Cpu -and $Action -in 'predict','calibrate','fit') {
    $options += @('--gpus','all','-e','JAX_PLATFORMS=cuda',
        '-e','XLA_FLAGS=--xla_gpu_autotune_level=0 --xla_gpu_enable_triton_gemm=false',
        '-e','JAX_COMPILATION_CACHE_DIR=/tmp/compiled')
} else {
    $options += @('-e','JAX_PLATFORMS=cpu')
}
function Get-OfflineMount([string]$Path, [string]$Target) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.PSProvider.Name -ne 'FileSystem' -or $item.FullName.StartsWith('\\') -or
        $item.FullName.Contains(',') -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Lokale Eingabe ohne Verzeichnislink erforderlich.'
    }
    '--mount'
    "type=bind,src=$($item.FullName),dst=/$Target,readonly"
}
$options += Get-OfflineMount $PSScriptRoot engine
if ($Action -notin 'overfit','pack') { $options += Get-OfflineMount $Models models }
if ($Action -eq 'test') {
    docker @options $image -m unittest test_fit_head test_head_regions test_mesh_overlay test_neck_bridge test_predict_head test_hair_shell test_seed_splats
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    $ehm = Join-Path $PSScriptRoot '../ehm-3dgs'
    $options += Get-OfflineMount $ehm ehm
    docker @options -e PYTHONPATH=/engine:/ehm --entrypoint python betaclaw-ehm:tracker -Bu -m unittest test_front_seed test_front_studio test_plate_motion test_hair_follow test_rig_motion test_neck_turn
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    docker @options -e PYTHONPATH=/engine:/ehm --entrypoint python betaclaw-ehm:local -Bu -m unittest test_triangle_splats test_photo_fit test_detail_score test_learning_pack test_teacher_data test_teacher_detail test_colab_fit_gnm test_blind_gate
    exit $LASTEXITCODE
}
if (!$Capture -or !$Receipt -or !$Run) { throw 'Capture, Receipt und Run sind erforderlich.' }
$videos = @('speech','turns','idle_expr')
$photos = @('front','left45','right45','portrait_34','smile_teeth','frown')
$learning = $photos + $videos
if ($Action -in 'overfit','pack') {
    if ($Roles -or !$Masks -or $Cpu) { throw 'Für overfit und pack nur Masks und die Standardquellen verwenden.' }
    $Roles = if ($Action -eq 'overfit') { $photos } else { $learning }
    $image = 'betaclaw-ehm:local'
    $options += @('--entrypoint','python')
    $options += Get-OfflineMount $Masks masks
    foreach ($role in $Roles) {
        $options += Get-OfflineMount (Join-Path $Run "learning/combined/$role") "combined/$role"
    }
}
if (!$Roles) { $Roles = $learning }
if ($Roles -contains 'holdout' -and ($Roles.Count -ne 1 -or $Action -eq 'calibrate')) {
    throw 'Prüfclip immer separat mit fester Identität verarbeiten.'
}
if ($Action -eq 'calibrate') { $Roles = $learning }
$split = if ($Roles -contains 'holdout') { 'holdout' } else { 'learning' }
$dir = Join-Path $Run $split
$identity = Join-Path $Run 'fixed/identity.safetensors'
if ($Action -in 'fit','overlay','bridge','overfit','pack' -or $split -eq 'holdout') {
    $options += Get-OfflineMount $identity 'fixed/identity.safetensors'
}
$options += Get-OfflineMount $Receipt 'receipt.json'
foreach ($role in $Roles) {
    $name = if ($role -in ($videos+'holdout')) { "$role.mp4" } else { "$role.png" }
    $options += Get-OfflineMount (Join-Path $Capture $name) "capture/$name"
}
if ($Action -in 'calibrate','fit') { $options += Get-OfflineMount (Join-Path $dir pred) pred }
if ($Action -in 'overlay','bridge') { $options += Get-OfflineMount (Join-Path $dir fits) fits }
$cmd = @('tracks.py',$Action) + $Roles
switch ($Action) {
    'predict' {
        $dest = Join-Path $dir pred
        $cmd = @('predict_head.py','--threads',$Threads)
        if (!$Cpu) { $cmd += '--cuda' }
        $cmd += $Roles
    }
    'calibrate' { $dest = Join-Path $Run fixed; $cmd = @('tracks.py','calibrate') }
    'fit' { $dest = Join-Path $dir fits }
    'overlay' { $dest = Join-Path $dir overlay }
    'overfit' {
        $dest = Join-Path $dir overfit
        $options += @('--gpus','all')
        $cmd = @('-Bu','overfit.py')
    }
    'pack' {
        $dest = Join-Path $dir package
        $options += Get-OfflineMount (Join-Path $dir 'overfit/step_1000/splats.safetensors') seed.safetensors
        $cmd = @('-Bu','learning_pack.py','/output/gnm-01.zip')
    }
    'bridge' {
        $dest = Join-Path $dir combined
        $options += Get-OfflineMount $Tracks torso
        $assets = Join-Path $PSScriptRoot '../../.local/creator20/ready/guava/assets/SMPLX'
        foreach ($file in 'smplx_faces.npy','SMPL-X__FLAME_vertex_ids.npy') {
            $options += Get-OfflineMount (Join-Path $assets $file) "assets/$file"
        }
        if ($Roles[0] -ne 'front') {
            $options += Get-OfflineMount (Join-Path $Run 'learning/combined/front/tracks_gnm.safetensors') 'seam.safetensors'
        }
        $cmd = @('combine.py') + $Roles
    }
}
$null = New-Item -ItemType Directory -Force $dest
$full = (Get-Item -LiteralPath $dest).FullName
if ($full.Contains(',') -or $full.StartsWith('\\') -or (Get-Item -LiteralPath $dest).LinkType) {
    throw 'Lokaler Ausgabeordner erforderlich.'
}
docker @options --mount "type=bind,src=$full,dst=/output" $image @cmd
exit $LASTEXITCODE
