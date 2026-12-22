#requires -Version 7.0
<#
Korpus Phase 2: Take1-Clips in den GNM-Parameterraum des Studio-v2-Modells tracken.

  .\track.ps1 track -Clips speech,turns,koerper            # GLR, GMR, Fit mit fixer Identität
  .\track.ps1 track -Clips speech -Overlay                 # zusätzlich overlay.mp4 für die Sichtprüfung
  .\track.ps1 summarize                                    # manifest.json, coverage.md, coverage.png

Ausgabe unter .local\corpus\take1\<Clip>\. Eingaben werden nur gelesen.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position = 0)]
    [ValidateSet('track', 'summarize')]
    [string]$Action,
    [string[]]$Clips,
    [switch]$Overlay,
    [switch]$OverlayOnly,
    [string]$Take = (Join-Path $env:USERPROFILE 'Downloads\Avatar Nicole\Take1'),
    [ValidateRange(0.1, 0.9)][double]$MemFraction = 0.5
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$image = 'betaclaw-gnm:tracker'
$identity = Join-Path $root '.local\creator20\gnm-01\dental\fixed\identity.safetensors'
$studio = Join-Path $root '.local\creator20\gnm-01\dental\learning'
$data = Join-Path $root '.local\corpus'
$take1 = Join-Path $data 'take1'

function Get-Mount([string]$Path, [string]$Target, [switch]$Writable) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.PSProvider.Name -ne 'FileSystem' -or $item.FullName.StartsWith('\\') -or
        $item.FullName.Contains(',') -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Lokale Eingabe ohne Verzeichnislink erforderlich: $Path"
    }
    $mode = if ($Writable) { '' } else { ',readonly' }
    '--mount'
    "type=bind,src=$($item.FullName),dst=$Target$mode"
}

$options = @('run', '--rm', '--pull', 'never', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges', '--user', '65532:65532', '-e', 'USER=worker',
    '-e', 'OPENBLAS_NUM_THREADS=2', '--pids-limit', '1024', '--tmpfs', '/tmp:rw,nosuid,nodev,size=2g',
    '-e', 'PYTHONPATH=/engine:/corpus')
$options += Get-Mount (Join-Path $root 'avatar-engine\gnm-head') '/engine'
$options += Get-Mount (Join-Path $root 'avatar-engine\corpus') '/corpus'
$options += Get-Mount (Join-Path $root '.local\creator20\gnm-models') '/models'

if ($Action -eq 'track') {
    if (!$Clips) { throw 'Clips angeben, z. B. -Clips speech,turns' }
    $null = New-Item -ItemType Directory -Force $take1
    $options += @('--gpus', 'all', '-e', 'JAX_PLATFORMS=cuda',
        '-e', 'XLA_FLAGS=--xla_gpu_autotune_level=0 --xla_gpu_enable_triton_gemm=false',
        '-e', 'JAX_COMPILATION_CACHE_DIR=/tmp/compiled',
        '-e', "XLA_PYTHON_CLIENT_MEM_FRACTION=$MemFraction")
    $options += Get-Mount $Take '/take'
    $options += Get-Mount $identity '/identity/identity.safetensors'
    $options += Get-Mount $take1 '/output' -Writable
    $extra = @()
    if ($Overlay) { $extra += '--overlay' }
    if ($OverlayOnly) { $extra += '--overlay-only' }
    docker @options $image /corpus/track_take.py @Clips @extra
    exit $LASTEXITCODE
}

$options += Get-Mount $data '/data' -Writable
$options += Get-Mount $studio '/studio'
$options += @('-e', 'JAX_PLATFORMS=cpu')
docker @options $image /corpus/summarize.py
exit $LASTEXITCODE
