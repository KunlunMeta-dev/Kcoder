# Keep release staging independent of the operator's installed search tools.
function Install-KCoderReleaseRipgrep {
    [CmdletBinding()]
    param([string]$Target, [string]$Directory)
    $targetName = switch ($Target) {
        'x86_64-pc-windows-msvc' { 'x86_64-pc-windows-msvc' }
        'x86_64-pc-windows-gnu' { 'x86_64-pc-windows-msvc' }
        'i686-pc-windows-msvc' { 'i686-pc-windows-msvc' }
        'aarch64-pc-windows-msvc' { 'aarch64-pc-windows-msvc' }
        default { return $false }
    }
    $version = if ($env:KCODER_RIPGREP_VERSION) { $env:KCODER_RIPGREP_VERSION } else { '15.1.0' }
    $name = "ripgrep-$version-$targetName"
    $rows = @(Get-Content -LiteralPath (Join-Path $PSScriptRoot 'ripgrep-pins.txt') |
        Where-Object { ($_ -split ' ')[0] -ceq "$name.zip" })
    if ($rows.Count -ne 1) { throw 'No pinned ripgrep release for this version and target' }
    $archiveDigest, $executableDigest = ($rows[0] -split ' ')[1,2]
    $binary = $env:KCODER_RIPGREP_BIN
    $path = Join-Path $Directory 'rg.exe'
    if ($binary) {
        if ((Get-FileHash -LiteralPath $binary -Algorithm SHA256).Hash -ne $executableDigest) {
            throw 'Configured ripgrep executable does not match the release pin'
        }
        New-Item -ItemType Directory -Force -Path $Directory | Out-Null
        Copy-Item -LiteralPath $binary -Destination $path
    } else {
        if ($env:KCODER_SKIP_RIPGREP_DOWNLOAD -eq '1') { return $false }
        $archive = Join-Path $Directory "$name.zip"
        New-Item -ItemType Directory -Force -Path $Directory | Out-Null
        $url = "https://github.com/BurntSushi/ripgrep/releases/download/$version/$name.zip"
        try {
            try { Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $archive }
            catch { Write-Warning 'ripgrep download unavailable. Using the Rust fallback.'; return $false }
            Add-Type -AssemblyName System.IO.Compression
            $stream = [IO.File]::OpenRead($archive)
            try {
                if ((Get-FileHash -InputStream $stream -Algorithm SHA256).Hash -ne $archiveDigest) {
                    throw 'ripgrep archive digest mismatch'
                }
                $stream.Position = 0
                $zip = [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Read)
                try {
                    $entries = @($zip.Entries | Where-Object { $_.FullName -ceq "$name/rg.exe" })
                    if ($entries.Count -ne 1) { throw 'Missing or duplicated ripgrep binary' }
                    $inputStream = $entries[0].Open()
                    try {
                        $output = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
                        try { $inputStream.CopyTo($output) } finally { $output.Dispose() }
                    } finally { $inputStream.Dispose() }
                } finally { $zip.Dispose() }
            } finally { $stream.Dispose() }
        } finally {
            if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive -Force }
        }
    }
    if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $executableDigest) {
        throw 'Staged ripgrep executable digest mismatch'
    }
    return $true
}
