param(
    [Parameter(Mandatory = $true)][string]$Repository,
    [Parameter(Mandatory = $true)][string]$StateRoot,
    [Parameter(Mandatory = $true)][string]$RunId,
    [Parameter(Mandatory = $true)][string]$ExpectedCommit,
    [Parameter(Mandatory = $true)][string]$NodeDirectory,
    [Parameter(Mandatory = $true)][string]$ElectronBinary,
    [switch]$SkipBuild,
    [switch]$PrepareOnly
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($RunId -notmatch '^[a-zA-Z0-9_.-]+$' -or $ExpectedCommit -notmatch '^[0-9a-f]{40}$') { throw 'Invalid host round identity' }
$Repository = (Resolve-Path -LiteralPath $Repository).Path
$StateRoot = (Resolve-Path -LiteralPath $StateRoot).Path
Set-Location -LiteralPath $Repository
if ((git rev-parse HEAD).Trim() -ne $ExpectedCommit) { throw 'Host source does not match the requested commit' }
if (@(git status --porcelain --untracked-files=no | Where-Object { $_.Trim() }).Count) { throw 'Host source contains tracked changes' }
$lock = [IO.File]::Open((Join-Path $StateRoot 'worker.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
$run = Join-Path $StateRoot ('runs/' + $RunId)
New-Item -ItemType Directory -Path $run -Force | Out-Null
$record = [ordered]@{ status = 'RUNNING'; commit = $ExpectedCommit; tree = (git rev-parse 'HEAD^{tree}').Trim(); results = @(); processId = $PID }
function Save-Host {
    $record.updatedAt = [DateTimeOffset]::UtcNow.ToString('o')
    [IO.File]::WriteAllText((Join-Path $run 'host-result.json'), ($record | ConvertTo-Json -Depth 10), [Text.UTF8Encoding]::new($false))
}
function Invoke-Check([string]$id, [string]$program, [string[]]$arguments) {
    while ((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB -lt 16) { Start-Sleep -Seconds 30 }
    $stdout = Join-Path $run ($id + '.stdout.log')
    $stderr = Join-Path $run ($id + '.stderr.log')
    $started = [DateTimeOffset]::UtcNow
    $record.activeStep = $id; Save-Host
    $child = Start-Process -FilePath $program -ArgumentList $arguments -WorkingDirectory $Repository -WindowStyle Hidden -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    $handle = $child.Handle
    $record.childPid = $child.Id; $record.childStartedAt = $child.StartTime.ToUniversalTime().ToString('o'); Save-Host
    $child.WaitForExit()
    $entry = [ordered]@{ id = $id; command = $program + ' ' + ($arguments -join ' '); exitCode = $child.ExitCode; seconds = [math]::Round(([DateTimeOffset]::UtcNow - $started).TotalSeconds, 2); stdout = $stdout; stderr = $stderr }
    $record.results += $entry; $record.childPid = $null; Save-Host
    $entry | ConvertTo-Json -Compress | Write-Output
    if ($child.ExitCode -ne 0) { throw ('Host check failed: ' + $id) }
}
try {
    Get-ChildItem Env: | Where-Object { $_.Name -like 'KCODER_*' } | ForEach-Object { Remove-Item -LiteralPath ('Env:' + $_.Name) }
    $env:Path = $NodeDirectory + ';' + (Join-Path $env:USERPROFILE '.cargo/bin') + ';' + $env:Path
    $env:CARGO_HOME = Join-Path $StateRoot 'cargo-home'
    $env:CARGO_TARGET_DIR = Join-Path $StateRoot 'target'
    $env:CARGO_BUILD_JOBS = '2'
    $env:RUST_TEST_THREADS = '2'
    $env:RUST_MIN_STACK = '16777216'
    $env:PNPM_STORE_DIR = Join-Path $StateRoot 'pnpm-store'
    $env:npm_config_cache = Join-Path $StateRoot 'npm-cache'
    $env:npm_config_devdir = Join-Path $StateRoot 'node-gyp'
    $env:ELECTRON_CACHE = Join-Path $StateRoot 'electron-cache'
    $env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $StateRoot 'playwright-browsers'
    $env:NODE_OPTIONS = '--max-old-space-size=4096'
    $env:TEMP = Join-Path $run 'temp'; $env:TMP = $env:TEMP
    New-Item -ItemType Directory -Path $env:TEMP -Force | Out-Null
    $env:KCODER_CONFIG_DIR = Join-Path $run 'build-profile'
    $env:KCODER_E2E_OUTPUT_ROOT = Join-Path $StateRoot 'e2e'
    $env:KCODER_E2E_RENDERER_ROOT = Join-Path $StateRoot 'renderer-dist'
    $env:KCODER_E2E_KCODER_BIN = Join-Path $env:CARGO_TARGET_DIR 'debug/kcoder.exe'
    $env:KCODER_E2E_ELECTRON_BIN = (Resolve-Path -LiteralPath $ElectronBinary).Path
    $env:KCODER_E2E_PROCESS_SUPERVISOR_BIN = Join-Path $env:CARGO_TARGET_DIR 'debug/kcoder-process-supervisor.exe'
    $node = Join-Path $NodeDirectory 'node.exe'
    if (!$SkipBuild) {
        Invoke-Check 'host-native-build' 'cargo.exe' @('build', '--locked', '--profile', 'test', '-p', 'kcoder_cli', '--bin', 'kcoder')
        Invoke-Check 'host-native-addon-build' 'cargo.exe' @('build', '--locked', '-p', 'kcoder_process_supervisor', '--lib', '--features', 'native-image-addon')
        Invoke-Check 'host-renderer-build' $node @((Join-Path $StateRoot 'tools/pnpm/bin/pnpm.cjs'), '--dir', 'apps/kcoder-studio/renderer', 'run', 'build', '--outDir', $env:KCODER_E2E_RENDERER_ROOT, '--emptyOutDir')
    }
    $record.binarySha256 = (Get-FileHash -LiteralPath $env:KCODER_E2E_KCODER_BIN -Algorithm SHA256).Hash
    $nativeAddon = Join-Path $env:CARGO_TARGET_DIR 'debug/kcoder_process_supervisor.dll'
    if (!(Test-Path -LiteralPath $nativeAddon -PathType Leaf)) { throw 'Windows source host requires the native-image-addon DLL; run without -SkipBuild to prepare it' }
    $record.nativeAddonSha256 = (Get-FileHash -LiteralPath $nativeAddon -Algorithm SHA256).Hash
    if ($PrepareOnly) { $record.status = 'PREPARED'; return }
    Invoke-Check 'host-harness' $node @('--test', 'apps/kcoder-studio/e2e/harness/run-context-output-root.test.mjs', 'apps/kcoder-studio/e2e/harness/windows-source-desktop.test.mjs', 'apps/kcoder-studio/e2e/harness/windows-state-directory.test.mjs')
    # The first execution of this new Native is measured separately. Functional
    # suites reuse its bytes but each obtains fresh owned desktop/profile state.
    foreach ($suite in @('startup', 'create', 'from-conversation', 'flow', 'close', 'auto-adopt')) {
        Invoke-Check ('host-' + $suite) $node @('apps/kcoder-studio/e2e/suites/browser/group-chat-studio-' + $suite + '.e2e.mjs')
    }
    $record.status = 'PASS'
} catch {
    $record.status = 'FAIL'; $record.error = $_.Exception.Message
    throw
} finally {
    $record.activeStep = $null; Save-Host; $lock.Dispose()
}
