#requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory, ParameterSetName='Video')][string]$Video,
    [Parameter(Mandatory, ParameterSetName='Track')][string]$Track,
    [Parameter(Mandatory, ParameterSetName='Text')][ValidateLength(1,4000)][string]$Text,
    [Parameter(Mandatory, ParameterSetName='Audio')][string]$Audio,
    [Parameter(Mandatory, ParameterSetName='Dialog')][switch]$Dialog,
    [Parameter(Mandatory, ParameterSetName='Microphone')][string]$Microphone,
    [Parameter(ParameterSetName='Dialog')][Parameter(ParameterSetName='Microphone')]
    [Parameter(ParameterSetName='Text')][Parameter(ParameterSetName='Audio')][switch]$Turn,
    [Parameter(ParameterSetName='Video')][Parameter(ParameterSetName='Track')]
    [Parameter(ParameterSetName='Text')][Parameter(ParameterSetName='Audio')][string]$Output,
    [Parameter(Mandatory, ParameterSetName='Camera')][string]$Camera,
    [Parameter(ParameterSetName='Video')][Parameter(ParameterSetName='Camera')]
    [ValidateSet('Studio','Landmarks','Yaw','Avatar')][string]$Drive = 'Studio',
    [string]$Model = (Join-Path $PSScriptRoot '../../.local/creator20/10/StudioKopf')
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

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

$gpu = @('run','--rm','--network','none','--pull','never','--gpus','all','--log-driver','none',
    '--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--user','65532:65532',
    '--pids-limit','1024','--tmpfs','/tmp:rw,nosuid,nodev,size=2g','-e','HOME=/tmp','-e','USER=worker',
    '-e','PYTHONPATH=/code/gnm-head:/code/ehm-3dgs','-e','OPENBLAS_NUM_THREADS=1','-e','OMP_NUM_THREADS=3')
$gpu += Get-StudioMount (Join-Path $PSScriptRoot '..') code
$gpu += Get-StudioMount $Model model
# Retain compiled kernels across disposable workers. No model or camera data goes here.
$cache = [IO.Directory]::CreateDirectory((Join-Path $PSScriptRoot '../../.local/creator20/10/.cuda-cache'))
$gpu += Get-StudioMount $cache.FullName compute -Writable
$gpu += @('-e','CUDA_CACHE_PATH=/compute','-e','CUDA_CACHE_MAXSIZE=734003200')
$worker = @('betaclaw-gnm:live')
$voice = $PSCmdlet.ParameterSetName -in @('Audio','Text','Dialog','Microphone')
if ($voice) {
    $worker += @('/code/gnm-head/voice_gnm.py','/model')
    if ($Turn) { $worker += '--turn' }
    if ($Text -or $Dialog) {
        if (!$Dialog -and (!$Text.Trim() -or $Text.Contains([char]0))) { throw 'Gesprochenen Text angeben.' }
        $program = 'pwsh.exe'
        $source = @('-NoProfile','-NonInteractive','-File',(Join-Path $PSScriptRoot 'voice.ps1'))
        if ($Dialog) {
            $source += '-Dialog'
            $worker += '--dialog'
        } else {
            $worker += '--marked'
        }
    } else {
        $program = 'ffmpeg.exe'
        $source = @('-v','error','-nostdin')
        if ($Microphone) {
            if ($Microphone -match ':video=') { throw 'Nur ein Audiogerät angeben.' }
            $source += @('-f','dshow','-audio_buffer_size','20','-i',"audio=$Microphone",'-flush_packets','1')
            $worker += '--microphone'
        } else {
            $source += @('-protocol_whitelist','file,pipe','-i',(Get-StudioPath $Audio).FullName)
        }
        $source += @('-map','0:a:0','-vn','-ac','1','-ar','24000','-f','s16le','pipe:1')
        $gpu += @('-e','HF_HUB_OFFLINE=1','-e','TRANSFORMERS_OFFLINE=1')
        $gpu += Get-StudioMount (Join-Path $PSScriptRoot '../../.local/creator20/09/models/wav2vec2-base-960h') voice
        $worker += @('--audio','/voice')
    }
} elseif ($Track) {
    $gpu += Get-StudioMount $Track motion.safetensors
    $worker += @('/code/gnm-head/turn_gnm.py','/model','/motion.safetensors')
} elseif ($Drive -ne 'Studio') {
    $worker += @('/code/gnm-head/turn_gnm.py','/model','--drive',$Drive)
} else {
    $worker += @('/code/gnm-head/live_gnm.py','/model')
}
if ($Output) {
    if ($Output -notmatch '\.mp4$' -or (Test-Path -LiteralPath $Output)) {
        throw 'Neue MP4-Datei als Ziel angeben.'
    }
    $dest = [IO.Path]::GetFullPath($Output, $PWD.Path)
    if ($Video) {
        $gpu += Get-StudioMount $Video input.mp4
        $worker += @('--video','/input.mp4')
    }
    $gpu += Get-StudioMount ([IO.Path]::GetDirectoryName($dest)) output -Writable
    $worker += @('--output',"/output/$([IO.Path]::GetFileName($dest))")
    if ($voice) {
        $Text | & $program @source | docker @gpu -i @worker
    } else {
        docker @gpu @worker
    }
    return
}

# Native PowerShell pipelines retain the last partial block until the next utterance.
function Start-VoiceProcess([string]$Tool, [string[]]$Arguments, [switch]$Receive, [switch]$Send) {
    $spec = [Diagnostics.ProcessStartInfo]::new($Tool)
    $spec.UseShellExecute = $false
    $spec.CreateNoWindow = $true
    $spec.RedirectStandardInput = $Receive
    $spec.RedirectStandardOutput = $Send
    foreach ($arg in $Arguments) { $spec.ArgumentList.Add($arg) }
    [Diagnostics.Process]::Start($spec)
}

function Invoke-LiveVoice {
    $producer = $renderer = $viewer = $inputPipe = $null
    try {
        $producer = Start-VoiceProcess $program $source -Send
        $renderer = Start-VoiceProcess 'docker.exe' ($gpu + '-i' + $worker) -Receive -Send
        $viewer = Start-VoiceProcess 'ffplay.exe' $player -Receive
        # A buffered 4096-byte pipe adds up to 85 ms at 24 kHz mono.
        $inputPipe = [IO.FileStream]::new($renderer.StandardInput.BaseStream.SafeFileHandle, [IO.FileAccess]::Write, 1)
        $sound = $producer.StandardOutput.BaseStream.CopyToAsync($inputPipe)
        $video = $renderer.StandardOutput.BaseStream.CopyToAsync($viewer.StandardInput.BaseStream)
        while (!$viewer.WaitForExit(50)) {
            if ($sound -and $sound.IsCompleted) {
                $sound.GetAwaiter().GetResult() | Out-Null
                $inputPipe.Close()
                $sound = $null
            }
            if ($video.IsCompleted) {
                $video.GetAwaiter().GetResult() | Out-Null
                $viewer.StandardInput.Close()
                $renderer.WaitForExit()
                $viewer.WaitForExit()
                if ($renderer.ExitCode -or ($producer.HasExited -and $producer.ExitCode)) {
                    throw 'Sprachvorschau fehlgeschlagen.'
                }
                break
            }
        }
        if ($viewer.ExitCode) { throw 'Wiedergabe fehlgeschlagen.' }
    } finally {
        if ($inputPipe) { $inputPipe.Dispose() }
        foreach ($process in @($producer,$renderer,$viewer)) {
            if (!$process) { continue }
            if (!$process.HasExited) { $process.Kill($true) }
            $process.Dispose()
        }
    }
}

if ($voice -and !$Microphone) {
    $player = @('-v','error','-autoexit','-framedrop','-flags','low_delay','-probesize','32768','-analyzeduration','1','-f','nut','-i','pipe:0')
    if ($Dialog) {
        Invoke-LiveVoice
    } else {
        $Text | & $program @source | docker @gpu -i @worker | ffplay @player
    }
    return
}

$player = @('-v','error','-autoexit','-framedrop','-probesize','32','-flags','low_delay',
    '-f','rawvideo','-video_size','720x1280','-pixel_format','rgb24','-framerate','24','-i','pipe:0')
if ($Microphone) {
    Invoke-LiveVoice
    return
}
if ($Track) {
    docker @gpu @worker | ffplay @player
    return
}

$source = if ($Camera) {
    $worker += '--realtime'
    @('-f','dshow','-rtbufsize','12M','-i',"video=$Camera")
} else {
    @('-re','-i',(Get-Item -LiteralPath $Video).FullName)
}
# Native pipelines preserve binary frames starting with PowerShell 7.4.
$filter = if ($Camera -and $Drive -in @('Yaw','Avatar')) {
    'fps=24,scale=720:720:force_original_aspect_ratio=increase,crop=720:720,pad=720:1280:0:0'
} else {
    'fps=24,scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280'
}
ffmpeg -v error @source -an -vf $filter -pix_fmt gray -f rawvideo pipe:1 |
    docker @gpu -i @worker |
    ffplay @player
