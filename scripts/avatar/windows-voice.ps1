# Fixed local Windows Desktop voices. Plain text on stdin, no SSML or output files.
param([ValidateSet('de','en')][string]$Language)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$text = [Console]::In.ReadToEnd().Trim()
if (!$text -or $text.Length -gt 8000) { exit 1 }
Add-Type -AssemblyName System.Speech
$voice = [System.Speech.Synthesis.SpeechSynthesizer]::new()
$buffer = [IO.MemoryStream]::new()
try {
    $voice.SelectVoice($(if ($Language -eq 'de') { 'Microsoft Hedda Desktop' } else { 'Microsoft Zira Desktop' }))
    $format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(24000,16,1)
    $voice.SetOutputToAudioStream($buffer,$format)
    Register-ObjectEvent -InputObject $voice -EventName VisemeReached -SourceIdentifier phonemes
    try {
        $voice.Speak($text)
        if ($buffer.Length -eq 0 -or $buffer.Length -gt 5760000) { exit 2 }
        # Desktop SAPI positions use the default 16 kHz clock for 24 kHz samples.
        # Durations already use milliseconds. Keep the two units separate.
        $marks = @(Get-Event -SourceIdentifier phonemes -ErrorAction SilentlyContinue | ForEach-Object {
            $p = $_.SourceEventArgs
            [int][Math]::Round($p.AudioPosition.TotalMilliseconds * 16)
            [int][Math]::Round($p.Duration.TotalMilliseconds * 24)
            [int]$p.Viseme
        })
    } finally { Unregister-Event -SourceIdentifier phonemes }
    $output = [IO.BinaryWriter]::new([Console]::OpenStandardOutput())
    $output.Write([int]$marks.Length)
    foreach ($value in $marks) { $output.Write([int]$value) }
    $buffer.WriteTo($output.BaseStream)
    $output.Flush()
} finally {
    $voice.Dispose()
    $buffer.Dispose()
}
