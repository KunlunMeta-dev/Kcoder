[CmdletBinding()]
param(
    [string]$Version,
    [string]$Target = "x86_64-pc-windows-msvc"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$repoDir = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
$installer = Join-Path $PSScriptRoot "install-kcoder.ps1"
if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) { throw "Windows installer script not found: $installer" }

$productVersion = (Get-Content -Raw (Join-Path $repoDir "apps/kcoder-studio/package.json") | ConvertFrom-Json).version
if (-not $Version) { $Version = $productVersion }
if ($Version -ne $productVersion) { throw "Archive version must match the frozen product version: $productVersion" }

$binary = $env:KCODER_RELEASE_BIN
if (-not $binary) { $binary = Join-Path $repoDir "target\$Target\release\kcoder.exe" }
if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) {
    $fallback = Join-Path $repoDir "target\release\kcoder.exe"
    if (Test-Path -LiteralPath $fallback -PathType Leaf) { $binary = $fallback }
}
if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) { throw "Release binary not found: $binary" }

$supervisorBinary = $env:KCODER_RELEASE_PROCESS_SUPERVISOR_BIN
if (-not $supervisorBinary) { $supervisorBinary = Join-Path $repoDir "target\$Target\release\kcoder-process-supervisor.exe" }
if (-not (Test-Path -LiteralPath $supervisorBinary -PathType Leaf)) {
    $fallbackSupervisor = Join-Path $repoDir "target\release\kcoder-process-supervisor.exe"
    if (Test-Path -LiteralPath $fallbackSupervisor -PathType Leaf) { $supervisorBinary = $fallbackSupervisor }
}
if (-not (Test-Path -LiteralPath $supervisorBinary -PathType Leaf)) {
    throw "Release process supervisor not found: $supervisorBinary"
}

. (Join-Path $repoDir "scripts/install/lib/ripgrep.ps1")

$outDir = $env:KCODER_RELEASE_OUT
if (-not $outDir) { $outDir = Join-Path $repoDir "target\dist" }
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$stage = Join-Path ([IO.Path]::GetTempPath()) ("kcoder-release-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $stage | Out-Null

try {
    & node (Join-Path $PSScriptRoot "cli-native-build.mjs") --stage $binary (Join-Path $stage "kcoder.exe")
    if ($LASTEXITCODE -ne 0) { throw "CLI release metadata staging failed" }
    Copy-Item -LiteralPath $supervisorBinary -Destination (Join-Path $stage "kcoder-process-supervisor.exe") -Force
    Copy-Item -LiteralPath $installer -Destination (Join-Path $stage "install-kcoder.ps1") -Force
    $archiveItems = @(
        (Join-Path $stage "kcoder.exe"),
        (Join-Path $stage "kcoder-process-supervisor.exe"),
        (Join-Path $stage "install-kcoder.ps1")
    )
    if (Install-KCoderReleaseRipgrep -Target $Target -Directory (Join-Path $stage "lib\kcoder")) {
        $archiveItems += (Join-Path $stage "lib")
    }
    & node (Join-Path $PSScriptRoot "artifact-manifest.mjs") --stage $stage cli $Target
    if ($LASTEXITCODE -ne 0) { throw "Release resource audit failed" }
    $archiveItems += (Join-Path $stage "kcoder-release-manifest.json")
    $archive = Join-Path $outDir "kcoder-$Version-$Target.zip"
    $latestArchive = Join-Path $outDir "kcoder-$Target.zip"
    Compress-Archive -LiteralPath $archiveItems -DestinationPath $archive -CompressionLevel Optimal -Force
    Copy-Item -LiteralPath $archive -Destination $latestArchive -Force

    $utf8 = New-Object System.Text.UTF8Encoding($false)
    foreach ($path in @($archive, $latestArchive)) {
        $digest = (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant()
        [IO.File]::WriteAllText("$path.sha256", "$digest  $([IO.Path]::GetFileName($path))`n", $utf8)
    }
    Write-Output $archive
} finally {
    Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
}
