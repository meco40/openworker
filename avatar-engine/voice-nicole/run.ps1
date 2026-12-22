#requires -Version 7.0
# Local runs of the Nicole voice pipeline inside the image (no host Python packages).
# Data: .local/voice-nicole (not in git). Base model: .local/lam-test/sarah/qwen3-tts-0.6b-base.
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position=0)]
    [ValidateSet('build','test','prepare','dryrun','smoke','evaluate')]
    [string]$Action,
    [string]$Run = 'dryrun',
    [string]$Ckpt = 'checkpoint-epoch-0'
)
$ErrorActionPreference = 'Stop'
$image = 'betaclaw-voice-nicole:local'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$data = Join-Path $root '.local/voice-nicole'
$base = Join-Path $root '.local/lam-test/sarah/qwen3-tts-0.6b-base'
$voice = Join-Path $root '.local/lam-test/sarah/nicole'

if ($Action -eq 'build') {
    docker build --tag $image $PSScriptRoot
    exit $LASTEXITCODE
}

# Source is mounted, so edits take effect without rebuilding the image (the image copy is a snapshot).
$dockerRun = @('run','--rm','--pull','never','--gpus','all',
    '-v',"${PSScriptRoot}:/app:ro",
    '-v',"${data}:/data",'-v',"${base}:/model:ro",'-v',"${voice}:/voice:ro",
    '-e','HF_HOME=/data/hf-cache','-e','PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True')

function Invoke-Voice([string[]]$Command) {
    docker @($dockerRun + $image + $Command)
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
}

switch ($Action) {
    'test' {
        docker run --rm --pull never -v "${PSScriptRoot}:/app:ro" $image python -m test_pipeline
        exit $LASTEXITCODE
    }
    'prepare' {
        Invoke-Voice @('python','-u','prepare_data.py',
            '--raw','/data/raw','--transcripts','/data/out/transcripts.json',
            '--ref_wav','/voice/ref.wav','--ref_text','/voice/ref.txt',
            '--out','/data/dataset','--tokenizer','/model/speech_tokenizer','--device','cuda:0')
    }
    # 3 optimizer steps, batch 2, talker backbone frozen: fits the 5 GB budget on the shared 5060 Ti.
    # Not a quality run; the A100 run trains everything (colab_fit_voice.py).
    'dryrun' {
        Invoke-Voice @('python','-u','finetune.py',
            '--init','/model','--train_jsonl','/data/dataset/train_with_codes.jsonl',
            '--output',"/data/runs/$Run",'--epochs','1','--max_steps','3',
            '--batch_size','2','--grad_accum','1','--dtype','bf16',
            '--freeze','talker.model.layers','--freeze','talker.model.text_embedding')
    }
    'smoke' {
        Invoke-Voice @('python','-u','evaluate.py','--init','/model',
            '--ckpt',"/data/runs/$Run/$Ckpt",'--dataset','/data/dataset',
            '--out',"/data/eval/$Run",'--smoke')
    }
    'evaluate' {
        Invoke-Voice @('python','-u','evaluate.py','--init','/model',
            '--ckpt',"/data/runs/$Run/$Ckpt",'--dataset','/data/dataset',
            '--out',"/data/eval/$Run")
    }
}
