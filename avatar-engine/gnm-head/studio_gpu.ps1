param([switch]$Preview)

function Get-StudioPath([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.PSProvider.Name -ne 'FileSystem' -or $item.FullName.StartsWith('\\') -or
        $item.FullName.Contains(',') -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Lokaler Pfad ohne Komma oder Verzeichnislink erforderlich.'
    }
    $item
}

function Get-StudioMount([string]$Path, [string]$Target, [switch]$Writable) {
    $item = Get-StudioPath $Path
    '--mount'
    "type=bind,src=$($item.FullName),dst=/$Target" + $(if (!$Writable) { ',readonly' })
}

function Get-StudioGpu([string]$Model) {
    $gpu = @('run','--rm','--network','none','--pull','never','--gpus','all','--log-driver','none',
        '--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--user','65532:65532',
        '--pids-limit','1024','--tmpfs','/tmp:rw,nosuid,nodev,size=2g','-e','HOME=/tmp','-e','USER=worker',
        '-e','PYTHONPATH=/code/gnm-head:/code/ehm-3dgs','-e','OPENBLAS_NUM_THREADS=1','-e','OMP_NUM_THREADS=3')
    $gpu += Get-StudioMount (Join-Path $PSScriptRoot '..') code
    $gpu += Get-StudioMount $Model model
    $network = Join-Path $PSScriptRoot '../../.local/creator20/gnm-models/audio2face-3d-v3.0/network.onnx'
    if (Test-Path -LiteralPath $network -PathType Leaf) {
        $gpu += Get-StudioMount $network a2f/network.onnx
        $jaw = Join-Path (Split-Path -Parent $network) 'model_data_Claire.npz'
        $gpu += Get-StudioMount $jaw a2f/model_data_Claire.npz
    }
    # Retain compiled kernels across disposable workers. No model or camera data goes here.
    $cache = [IO.Directory]::CreateDirectory((Join-Path $PSScriptRoot '../../.local/creator20/10/.cuda-cache'))
    $gpu += Get-StudioMount $cache.FullName compute -Writable
    $gpu += @('-e','CUDA_CACHE_PATH=/compute','-e','CUDA_CACHE_MAXSIZE=734003200')
    $gpu
}

if ($Preview) {
    $ErrorActionPreference = 'Stop'
    $base = Join-Path $PSScriptRoot '../../.local/creator20'
    $gpu = @(Get-StudioGpu (Join-Path $base '10/StudioKopf'))
    $voice = Join-Path $base '09/models/wav2vec2-base-960h'
    if (Test-Path -LiteralPath $voice -PathType Container) {
        $gpu += Get-StudioMount $voice voice
    }
    $gpu += @('-i','-e','HF_HUB_OFFLINE=1','-e','TRANSFORMERS_OFFLINE=1',
        '-w','/code/gnm-head','betaclaw-gnm:live','/code/gnm-head/studio_preview.py')
    ConvertTo-Json -InputObject $gpu -Compress
}
