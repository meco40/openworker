#requires -Version 7.0
# Phase-1 render-net proof. Runs in betaclaw-gnm:live (torch 2.7.1 + CUDA, gsplat, ffmpeg).
# Inputs are mounted read-only. Only .local/neural-render receives output.
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position = 0)]
    [ValidateSet('extract', 'build', 'test', 'train', 'eval', 'bench', 'smoke')]
    [string]$Action,
    [string]$Run = 'smoke',
    [string]$Resume,
    [ValidateRange(1, 1000000)][int]$Steps = 300,
    [ValidateRange(1, 32)][int]$Pairs = 2,
    [ValidateRange(0, 100000)][int]$Frames = 0
)
$ErrorActionPreference = 'Stop'
$image = 'betaclaw-gnm:live'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$engine = Join-Path $root 'avatar-engine'
$work = Join-Path $root '.local/neural-render'
$creator = Join-Path $root '.local/creator20'
$live = Join-Path $creator '10/StudioKopf'
$checkpoints = Join-Path $creator 'ready/hub/checkpoints'
$rvm = Join-Path $creator 'models/rvm_mobilenetv3_fp32.onnx'
$holdoutVideo = Join-Path $creator 'aufnahme-studio-v2/holdout.mp4'
$holdoutTracks = Join-Path $creator 'gnm-01/dental/holdout/combined/holdout/tracks_gnm.safetensors'
$zip = Join-Path $creator 'gnm-01/dental/learning/package/gnm-01.zip'
$pack = Join-Path $work 'pack'
$dataset = Join-Path $work 'dataset'
$runs = Join-Path $work 'runs'

function Get-Mount([string]$Source, [string]$Target, [switch]$Writable) {
    $item = Get-Item -LiteralPath $Source -Force
    if ($item.FullName.Contains(',') -or $item.FullName.StartsWith('\\')) {
        throw "Lokaler Pfad ohne Komma erforderlich: $Source"
    }
    $mode = if ($Writable) { '' } else { ',readonly' }
    "type=bind,src=$($item.FullName),dst=$Target$mode"
}

function Invoke-Container([string[]]$Mounts, [string[]]$Cmd, [switch]$Cpu, [string]$Workdir) {
    $options = @('--rm', '--pull', 'never', '--network', 'none', '--read-only',
        '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--shm-size', '2g',
        '--tmpfs', '/tmp:rw,nosuid,nodev,size=4g', '-e', 'HOME=/tmp',
        '-e', 'PYTHONPATH=/engine/gnm-head:/engine/ehm-3dgs:/engine/neural-render',
        '-e', 'EHM_CHECKPOINTS=/checkpoints', '-e', 'PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True')
    if (-not $Cpu) { $options += @('--gpus', 'all') }
    if ($Workdir) { $options += @('--workdir', $Workdir) }
    foreach ($mount in $Mounts) { $options += @('--mount', $mount) }
    docker run @options --entrypoint python $image @Cmd
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
}

$engineMount = Get-Mount $engine '/engine'
New-Item -ItemType Directory -Force $work, $runs | Out-Null

switch ($Action) {
    'extract' {
        if (Test-Path (Join-Path $pack 'manifest.json')) { Write-Host "Pack vorhanden: $pack"; break }
        Expand-Archive -LiteralPath $zip -DestinationPath $pack
        Write-Host "Pack entpackt nach $pack"
    }
    'build' {
        $mounts = @($engineMount, (Get-Mount $live '/live'), (Get-Mount $pack '/pack'),
            (Get-Mount $holdoutVideo '/holdout/holdout.mp4'),
            (Get-Mount $holdoutTracks '/holdout/tracks_gnm.safetensors'),
            (Get-Mount $rvm '/models/rvm.onnx'), (Get-Mount $work '/work' -Writable))
        Invoke-Container $mounts @('-Bu', '/engine/neural-render/build_dataset.py',
            '--pack', '/pack', '--live', '/live',
            '--holdout-video', '/holdout/holdout.mp4',
            '--holdout-tracks', '/holdout/tracks_gnm.safetensors',
            '--rvm', '/models/rvm.onnx', '--output', '/work/dataset')
    }
    'test' {
        Invoke-Container @($engineMount) @('-m', 'unittest', '-v', 'test_neural_render') -Cpu -Workdir '/engine/neural-render'
    }
    'train' {
        $cmd = @('-Bu', '/engine/neural-render/train.py', '--dataset', '/dataset', '--live', '/live',
            '--checkpoints', '/checkpoints', '--output', "/runs/$Run", '--steps', "$Steps", '--pairs', "$Pairs")
        if ($Resume) { $cmd += @('--resume', "/runs/$Resume/latest.pt") }
        Invoke-Container @($engineMount, (Get-Mount $dataset '/dataset'), (Get-Mount $live '/live'),
            (Get-Mount $checkpoints '/checkpoints'), (Get-Mount $runs '/runs' -Writable)) $cmd
    }
    'eval' {
        $cmd = @('-Bu', '/engine/neural-render/evaluate.py', '--dataset', '/dataset', '--live', '/live',
            '--checkpoints', '/checkpoints', '--net', "/runs/$Run", '--output', "/runs/$Run/eval")
        if ($Frames) { $cmd += @('--frames', "$Frames") }
        Invoke-Container @($engineMount, (Get-Mount $dataset '/dataset'), (Get-Mount $live '/live'),
            (Get-Mount $checkpoints '/checkpoints'), (Get-Mount $runs '/runs' -Writable)) $cmd
    }
    'bench' {
        $cmd = @('-Bu', '/engine/neural-render/benchmark.py', '--dataset', '/dataset', '--live', '/live',
            '--net', "/runs/$Run", '--output', "/runs/$Run/benchmark.json")
        Invoke-Container @($engineMount, (Get-Mount $dataset '/dataset'), (Get-Mount $live '/live'),
            (Get-Mount $runs '/runs' -Writable)) $cmd
    }
    'smoke' {
        foreach ($step in 'train', 'eval', 'bench') {
            & $PSCommandPath $step -Run $Run -Steps $Steps -Pairs $Pairs
            if ($LASTEXITCODE) { exit $LASTEXITCODE }
        }
    }
}
