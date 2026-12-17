#requires -Version 7.0
function Resolve-AvatarPath([string]$Path, [switch]$File, [switch]$Tree) {
    if ([string]::IsNullOrWhiteSpace($Path) -or $Path -match '^[\\/]{2}|[\x00-\x1f"<>|*?]' -or
        ($Path -replace '^[A-Za-z]:[\\/]', '') -match ':') { throw 'Lokaler Dateipfad erforderlich.' }
    $full = [IO.Path]::GetFullPath($Path, $PWD.ProviderPath)
    $current = [IO.Path]::GetPathRoot($full)
    if ($IsWindows -and ($current -notmatch '^[A-Za-z]:\\$' -or
        [IO.DriveInfo]::new($current).DriveType -notin 'Fixed','Removable')) {
        throw 'Lokaler Datenträger erforderlich.'
    }
    if ($full -eq $current) { throw 'Kein Laufwerksstamm als Arbeitsordner.' }
    foreach ($part in $full.Substring($current.Length).Split([IO.Path]::DirectorySeparatorChar, [StringSplitOptions]::RemoveEmptyEntries)) {
        if ($part -match '[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)') { throw 'Ungültiger Pfadteil.' }
        $current = [IO.Path]::Combine($current, $part)
        try { $attr = [IO.File]::GetAttributes($current) }
        catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { continue }
        if ($attr -band [IO.FileAttributes]::ReparsePoint) { throw 'Keine Links oder Reparse Points zulässig.' }
    }
    if ($File -and ![IO.File]::Exists($full)) { throw 'Eingabedatei fehlt.' }
    if ($Tree) {
        if (![IO.Directory]::Exists($full)) { throw 'Arbeitsordner fehlt.' }
        $links = Get-ChildItem -LiteralPath $full -Recurse -Force -Attributes ReparsePoint -ErrorAction Stop
        if ($links) { throw 'Reparse Point im Arbeitsordner.' }
    }
    return $full
}

# FFmpeg resets input options after every -i. Never auto-detect a playlist.
function Invoke-AvatarMedia {
    $Tool = $args[0]
    if ($Tool -notin 'ffmpeg','ffprobe') { throw 'Unbekanntes Werkzeug.' }
    $command = @()
    for ($i = 1; $i -lt $args.Count; $i++) {
        if ($args[$i] -eq '-i') {
            $inputFile = Resolve-AvatarPath $args[++$i] -File
            $format = switch -Regex ([IO.Path]::GetExtension($inputFile)) {
                '^\.(mp4|mov|m4v|m4a)$' { '-f','mov','-enable_drefs','0' }
                '^\.(webm|mkv)$' { '-f','matroska' }
                '^\.png$' { '-f','png_pipe' }
                '^\.jpe?g$' { '-f','jpeg_pipe' }
                '^\.rgb$' { '-f','rawvideo' }
                '^\.(wav|mp3|flac|ogg|aac)$' { '-f',$_.Substring(1).ToLowerInvariant() }
                default { throw 'Unzulässiges Medienformat.' }
            }
            $command += @('-protocol_whitelist','file') + $format + @('-i',$inputFile)
        } elseif ($Tool -eq 'ffmpeg' -and $i -eq $args.Count-1 -and $args[$i] -ne '-') {
            $command += Resolve-AvatarPath $args[$i]
        } else {
            $command += $args[$i]
        }
    }
    & $Tool @command
}

function Get-AvatarCrop([string]$Crop) {
    if ($Crop -notmatch '\A([1-9]\d{0,4}):(\d{1,5}):(\d{1,5})\z') { throw 'Ausschnitt als Größe:x:y angeben.' }
    return "crop=$($Matches[1]):$Crop"
}
