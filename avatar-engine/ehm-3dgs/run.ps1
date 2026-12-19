#requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position=0)]
    [ValidateSet('build', 'build-tracker', 'prepare', 'probe', 'survey', 'check', 'matte', 'probe-tracker', 'track', 'pack', 'train', 'anatomy', 'review', 'replay', 'measure', 'test')]
    [string]$Action,
    [string]$Capture,
    [string]$Models = (Join-Path $PSScriptRoot '../../.local/creator20/models'),
    [string]$Prepared = (Join-Path $PSScriptRoot '../../.local/creator20/ready'),
    [string]$Masks,
    [string]$Tracks,
    [string]$Run,
    [string]$Output,
    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$')][string]$Persona,
    [ValidateRange(4,100000)][int]$Steps = 1200,
    [switch]$Draft,
    [switch]$Quality,
    [switch]$Premium,
    [switch]$Student,
    [switch]$WithHands,
    [string]$Resume,
    [string]$Fitted,
    [string]$StudentRun,
    [switch]$PoseOnly
)
$ErrorActionPreference = 'Stop'
$image = 'betaclaw-ehm:local'
if ($Action -eq 'build') {
    docker build --tag $image $PSScriptRoot
    exit $LASTEXITCODE
}
if ($Action -eq 'build-tracker') {
    docker build -f (Join-Path $PSScriptRoot 'Dockerfile.tracking') --tag betaclaw-ehm:tracker $PSScriptRoot
    exit $LASTEXITCODE
}
if ($Action -eq 'prepare') {
    python -B (Join-Path $PSScriptRoot 'prepare_models.py') $Models $Prepared
    exit $LASTEXITCODE
}
if ($Resume -and $Fitted) {throw 'Resume und Fitted schließen sich aus.'}
if ($Resume -or $Fitted) { $Premium = $true }
if ($Premium) {
    if ($Action -ne 'train') { throw 'Premium nur für train.' }
    $Quality = $true
}
if ($WithHands -and $Action -notin 'check','matte','probe-tracker','track','train') {throw 'WithHands erfordert Aufnahme.'}
if ($Draft -and $Action -notin 'check','matte','probe-tracker','track','pack','train') { throw 'Ungültige Aktion für -Draft.' }
if ($Student -and !$Fitted) { throw 'Student erfordert den Ordner Fitted.' }
if ($Quality -and $Action -notin 'track','train') { throw 'Qualitätsmodus nur für track und train.' }
if ($Action -in 'train','anatomy','review','replay','measure' -and !$Persona) { throw 'Persona fehlt.' }
if (($StudentRun -or $PoseOnly) -and $Action -ne 'anatomy') { throw 'StudentRun und PoseOnly nur für anatomy.' }

function Resolve-EngineDirectory([string]$Location, [string]$Label) {
    if (!$Location) { throw "Verzeichnis fehlt für $Label." }
    $item = Get-Item -LiteralPath $Location -Force
    if (!$item.PSIsContainer -or $item.PSProvider.Name -ne 'FileSystem' -or
        $item.FullName.StartsWith('\\') -or $item.FullName.Contains(',') -or !$item.Parent) {
        throw "Ungültiger lokaler Ordner für $Label."
    }
    for ($parent = $item; $parent; $parent = $parent.Parent) {
        if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Keine Verzeichnislinks.' }
    }
    return $item.FullName
}

$options = @('run','--rm','--pull','never','--network','none','--read-only',
    '--cap-drop','ALL','--security-opt','no-new-privileges','--pids-limit','512',
    '--user','65532:65532','-e','USER=worker')
if ($Action -in 'probe','test','matte','train','anatomy','track','probe-tracker','replay','measure') { $options += @('--gpus','all') }
$inputs = @{}
$dest = $null
if ($Action -in 'track','probe-tracker') {
    $image = 'betaclaw-ehm:tracker'
    $options += @('--tmpfs','/tmp:rw,noexec,nosuid,nodev,size=16g',
        '--tmpfs','/opt/tracker:rw,noexec,nosuid,nodev,size=128m,mode=1777',
        '--tmpfs','/opt/guava:rw,noexec,nosuid,nodev,size=128m,mode=1777')
    $inputs.weights = $Prepared
} else {
    $options += @('--tmpfs','/tmp:rw,noexec,nosuid,nodev,size=1g')
}
if ($Action -in 'survey','check','matte','pack','train','track','probe-tracker','measure') { $inputs.capture = $Capture }
if ($Action -in 'matte','measure') { $inputs.models = $Models }
if ($Resume) { $inputs.resume = $Resume }
if ($Fitted) { $inputs.fitted = $Fitted }
if ($Action -in 'pack','train') { $inputs.masks = $Masks }
if (($Action -eq 'train' -and $Quality) -or $Action -eq 'measure') { $inputs.checkpoints = Join-Path $Prepared 'hub/checkpoints' }
if ($Action -in 'pack','train','replay','measure') { $inputs.tracks = $Tracks }
if ($Action -in 'review','replay','measure') { $inputs['run-data'] = $Run }
if ($Action -eq 'anatomy') {
    if (!$PSBoundParameters.ContainsKey('Steps')) { $Steps = 3200 }
    $inputs['run-data'] = $Run
    $inputs.capture = $Capture
    $inputs.tracks = $Tracks
    $inputs.assets = Join-Path $Prepared 'tracker/assets'
    $inputs.landmarker = Join-Path $Prepared 'tracker/pretrained/mediapipe'
    $inputs.checkpoints = Join-Path $Prepared 'hub/checkpoints'
    if ($StudentRun) { $inputs.student = $StudentRun }
}
foreach ($key in @($inputs.Keys)) {
    $inputs[$key] = Resolve-EngineDirectory $inputs[$key] $key
    $options += @('--mount', "type=bind,src=$($inputs[$key]),dst=/$key,readonly")
}
if ($Action -in 'matte','track','pack','train','anatomy' -or ($Action -eq 'probe-tracker' -and $Output)) {
    if (!$Output -or (Test-Path -LiteralPath $Output)) { throw 'Neues Ausgabeverzeichnis angeben.' }
    $parent = Resolve-EngineDirectory (Split-Path -Parent ([IO.Path]::GetFullPath($Output, $PWD.Path))) 'output'
    foreach ($path in $inputs.Values) {
        if (($parent + '\').StartsWith($path + '\', [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Ausgabe muss außerhalb der Eingaben liegen.'
        }
    }
    $null = New-Item -ItemType Directory -Path $Output
    $dest = Resolve-EngineDirectory $Output 'output'
    if ($Action -ne 'anatomy') { $options += @('--mount',"type=bind,src=$dest,dst=/output") }
}
if ($Action -eq 'anatomy') {
    # Training and replay use different writable mounts. Face motion is external
    # to the package and only extracted once the learned weights are frozen.
    $fit = (New-Item -ItemType Directory -Path (Join-Path $dest 'fit')).FullName
    $training = $options + @('--mount',"type=bind,src=$fit,dst=/output",'--entrypoint','python')
    docker @training betaclaw-ehm:tracker -Bu anatomy_targets.py
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    docker @training $image -Bu anatomy_fit.py prepare --persona $Persona
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    docker @training $image -Bu anatomy_fit.py fit --persona $Persona --steps $Steps
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    $options += @('--mount',"type=bind,src=$fit,dst=/fit,readonly")
    $arguments = @('export','--persona',$Persona,'--steps',"$Steps")
    if (!$PoseOnly) {
        $motion = (New-Item -ItemType Directory -Path (Join-Path $dest 'motion')).FullName
        docker @options --mount "type=bind,src=$motion,dst=/output" --entrypoint python betaclaw-ehm:tracker -Bu anatomy_targets.py --motion
        if ($LASTEXITCODE) { exit $LASTEXITCODE }
        $options += @('--mount',"type=bind,src=$motion,dst=/motion,readonly")
        $arguments += @('--tracked','--fuse-lips')
    }
    $variants = @('teacher')
    if ($StudentRun) { $variants += 'student' }
    foreach ($variant in $variants) {
        $folder = (New-Item -ItemType Directory -Path (Join-Path $dest $variant)).FullName
        if ($variant -eq 'student') { $arguments += '--student' }
        docker @options --mount "type=bind,src=$folder,dst=/output" --entrypoint python $image -Bu anatomy_fit.py @arguments
        if ($LASTEXITCODE) { exit $LASTEXITCODE }
    }
} elseif ($Action -eq 'test') {
    docker @options --entrypoint python $image -Bu -m unittest discover -v
} else {
    $arguments = @($Action)
    if ($Draft) { $arguments += '--draft' }
    if ($Quality) { $arguments += '--quality' }
    if ($Premium) { $arguments += '--premium' }
    if ($Student) { $arguments += '--student' }
    if ($WithHands) { $arguments += '--with-hands' }
    if ($Resume) { $arguments += '--resume' }
    if ($Fitted) { $arguments += '--fitted' }
    if ($Persona) { $arguments += @('--persona',$Persona) }
    if ($Action -eq 'train') { $arguments += @('--steps',"$Steps") }
    try {
        if ($Action -eq 'pack') {
            docker @options --entrypoint python $image -Bu colab_fit.py @arguments
        } else {
            docker @options $image @arguments
        }
    }
    finally {
        if ($LASTEXITCODE -ne 0 -and $dest -and (Test-Path -LiteralPath $dest -PathType Container)) {
            # Only an empty directory created by this invocation is disposable.
            if (!(Get-ChildItem -LiteralPath $dest -Force)) { [IO.Directory]::Delete($dest, $false) }
        }
    }
}
exit $LASTEXITCODE
