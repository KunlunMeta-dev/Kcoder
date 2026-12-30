param(
    [Parameter(Mandatory = $true)][string]$Repository,
    [Parameter(Mandatory = $true)][string]$StateRoot,
    [Parameter(Mandatory = $true)][string]$RunId,
    [Parameter(Mandatory = $true)][string]$ExpectedCommit,
    [string]$NodeDirectory,
    [string]$PnpmCli,
    [string[]]$Steps = @(),
    [int]$MinimumFreeMemoryGB = 16,
    [switch]$StopOnFailure,
    [switch]$Resume,
    [switch]$ListSteps
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$matrix = @(
    @{ id = '01-fmt'; executable = 'cargo.exe'; arguments = @('fmt', '--all', '--check') },
    @{ id = '02-clippy'; executable = 'cargo.exe'; arguments = @('clippy', '-p', 'kcoder_config', '-p', 'kcoder_tools', '-p', 'kcoder_state', '-p', 'kcoder_engine', '-p', 'kcoder_cli', '--all-targets', '--', '-D', 'warnings') },
    @{ id = '03-config'; executable = 'cargo.exe'; arguments = @('test', '-p', 'kcoder_config') },
    @{ id = '04-tools'; executable = 'cargo.exe'; arguments = @('test', '-p', 'kcoder_tools', '--test', 'group_workspace_read', '--test', 'group_chat') },
    @{ id = '05-types'; executable = 'cargo.exe'; arguments = @('test', '-p', 'kcoder_types', 'group_chat') },
    @{ id = '06-state'; executable = 'cargo.exe'; arguments = @('test', '-p', 'kcoder_state', 'group_chat') },
    @{ id = '07-engine'; executable = 'cargo.exe'; arguments = @('test', '-p', 'kcoder_engine', '--test', 'group_chat_coordinator', '--test', 'group_chat_machine', '--test', 'group_chat_context', '--test', 'group_chat_floor', '--test', 'group_chat_voting') },
    @{ id = '08-engine-lib'; executable = 'cargo.exe'; arguments = @('test', '-p', 'kcoder_engine', '--lib', 'group_chat') },
    @{ id = '09-cli'; executable = 'cargo.exe'; arguments = @('test', '-p', 'kcoder_cli', '--bin', 'kcoder', 'group', '--', '--test-threads=1') },
    @{ id = '10-contracts'; executable = 'node.exe'; arguments = @('scripts/contracts/generate.mjs', '--check') },
    @{ id = '11-typecheck'; executable = 'pnpm'; arguments = @('--dir', 'apps/kcoder-studio/renderer', 'typecheck') },
    @{ id = '12-vitest'; executable = 'pnpm'; arguments = @('exec', 'vitest', 'run', 'src/features/group-chat', 'src/kcoder', '--maxWorkers=2'); directory = 'apps/kcoder-studio/renderer' }
)
if ($ListSteps) { $matrix | ConvertTo-Json -Depth 5; return }
if ($RunId -notmatch '^[a-zA-Z0-9_.-]+$' -or $ExpectedCommit -notmatch '^[0-9a-f]{40}$') {
    throw 'Invalid round identity'
}
$Repository = (Resolve-Path -LiteralPath $Repository).Path
$StateRoot = (Resolve-Path -LiteralPath $StateRoot).Path
Set-Location -LiteralPath $Repository
$head = (git rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $head -ne $ExpectedCommit) { throw 'Worker checkout does not match the requested commit' }
$changes = @(git status --porcelain --untracked-files=no | Where-Object { $_.Trim().Length -gt 0 })
if ($changes.Count) { throw ('Worker contains tracked changes: ' + ($changes -join ', ')) }
$selected = @($matrix | Where-Object { $Steps.Count -eq 0 -or $_.id -in $Steps })
if ($selected.Count -eq 0 -or @($Steps | Where-Object { $_ -notin $matrix.id }).Count) { throw 'Unknown matrix step' }
if ($Steps.Count) {
    if (@($Steps | Select-Object -Unique).Count -ne $Steps.Count) { throw 'Duplicate matrix step' }
    # Fast/slow plans order uncovered checks before the unchanged full Clippy.
    $selected = @($Steps | ForEach-Object { $selector = $_; $matrix | Where-Object { $_.id -eq $selector } })
}
$run = Join-Path $StateRoot ('runs/' + $RunId)
New-Item -ItemType Directory -Path $run -Force | Out-Null
$lock = [IO.File]::Open((Join-Path $StateRoot 'worker.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
$statusPath = Join-Path $run 'status.json'
$record = [ordered]@{
    schemaVersion = 1; runId = $RunId; commit = $head; tree = (git rev-parse 'HEAD^{tree}').Trim();
    startedAt = [DateTimeOffset]::UtcNow.ToString('o'); state = 'starting'; activeStep = $null;
    results = @(); processId = $PID; environment = $null
}
function Save-Status {
    $record.updatedAt = [DateTimeOffset]::UtcNow.ToString('o')
    $temporary = $statusPath + '.new'
    [IO.File]::WriteAllText($temporary, ($record | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
    if (Test-Path -LiteralPath $statusPath) { [IO.File]::Replace($temporary, $statusPath, [System.Management.Automation.Language.NullString]::Value) }
    else { [IO.File]::Move($temporary, $statusPath) }
}
function Wait-Memory {
    while ((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB -lt $MinimumFreeMemoryGB) {
        $record.state = 'waiting_for_memory'
        Save-Status
        Start-Sleep -Seconds 30
    }
}
try {
    if ($Resume -and (Test-Path -LiteralPath $statusPath)) {
        $previous = Get-Content -LiteralPath $statusPath -Raw | ConvertFrom-Json
        if ($previous.commit -ne $head) { throw 'Cannot resume results from a different commit' }
        $record.results = @($previous.results | Where-Object { $_.status -eq 'PASS' })
    }
    # These variables are process-local. Other checkouts and installed profiles retain their own environment.
    Get-ChildItem Env: | Where-Object { $_.Name -like 'KCODER_*' } | ForEach-Object { Remove-Item -LiteralPath ('Env:' + $_.Name) }
    $env:CARGO_HOME = Join-Path $StateRoot 'cargo-home'
    $env:CARGO_TARGET_DIR = Join-Path $StateRoot 'target'
    $env:CARGO_BUILD_JOBS = '2'
    $env:CARGO_TERM_COLOR = 'never'
    $env:RUST_TEST_THREADS = '2'
    # Preserve printed platform skips; an early-returning test must not look like coverage.
    $env:RUST_TEST_NOCAPTURE = '1'
    $env:RUST_MIN_STACK = '16777216'
    $env:RUST_BACKTRACE = '0'
    $env:PYTHONUTF8 = '1'
    $env:NODE_OPTIONS = '--max-old-space-size=4096'
    $env:PNPM_STORE_DIR = Join-Path $StateRoot 'pnpm-store'
    $env:npm_config_cache = Join-Path $StateRoot 'npm-cache'
    $env:npm_config_devdir = Join-Path $StateRoot 'node-gyp'
    $env:ELECTRON_CACHE = Join-Path $StateRoot 'electron-cache'
    $env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $StateRoot 'playwright-browsers'
    $env:TEMP = Join-Path $run 'temp'
    $env:TMP = $env:TEMP
    $env:KCODER_CONFIG_DIR = Join-Path $run 'profile'
    $env:KCODER_E2E_PROCESS_SUPERVISOR_BIN = Join-Path $env:CARGO_TARGET_DIR 'debug/kcoder-process-supervisor.exe'
    foreach ($directory in @($env:TEMP, $env:KCODER_CONFIG_DIR)) { New-Item -ItemType Directory -Path $directory -Force | Out-Null }
    $env:Path = (Join-Path $env:USERPROFILE '.cargo/bin') + ';' + $env:Path
    if ($NodeDirectory) { $env:Path = $NodeDirectory + ';' + $env:Path }
    $record.environment = [ordered]@{ rustc = (& rustc.exe -Vv | Out-String).Trim(); node = (& node.exe --version | Out-String).Trim(); cargoHome = $env:CARGO_HOME; target = $env:CARGO_TARGET_DIR; testThreads = 2; cargoJobs = 2; testOutputCapturedByHarness = $false }
    Save-Status
    # Cargo validates the owned helper against every new source checkout.
    & {
        Wait-Memory
        $record.state = 'preparing_supervisor'
        Save-Status
        $supervisor = Start-Process -FilePath (Get-Command cargo.exe).Source -ArgumentList @('build', '--locked', '-p', 'kcoder_process_supervisor', '--bin', 'kcoder-process-supervisor') -WorkingDirectory $Repository -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $run 'supervisor.stdout.log') -RedirectStandardError (Join-Path $run 'supervisor.stderr.log')
        $null = $supervisor.Handle
        $record.preflightChildPid = $supervisor.Id
        $record.preflightChildStartedAt = $supervisor.StartTime.ToUniversalTime().ToString('o')
        Save-Status
        while (!$supervisor.WaitForExit(30000)) { Save-Status }
        $supervisor.WaitForExit()
        if ($null -eq $supervisor.ExitCode -or $supervisor.ExitCode -ne 0) { throw 'Owned process supervisor build failed; inspect supervisor.stderr.log' }
        $record.preflightChildPid = $null
        $record.supervisorSha256 = (Get-FileHash -LiteralPath $env:KCODER_E2E_PROCESS_SUPERVISOR_BIN -Algorithm SHA256).Hash
        Save-Status
    }
    foreach ($step in $selected) {
        if ($Resume -and @($record.results | Where-Object { $_.id -eq $step.id -and $_.status -eq 'PASS' }).Count) { continue }
        $record.activeStep = $step.id
        Wait-Memory
        $record.state = 'running'
        $stdout = Join-Path $run ($step.id + '.stdout.log')
        $stderr = Join-Path $run ($step.id + '.stderr.log')
        $directory = if ($step.directory) { Join-Path $Repository $step.directory } else { $Repository }
        $arguments = @($step.arguments)
        $executable = $step.executable
        if ($executable -eq 'pnpm') {
            if (!$PnpmCli -or !(Test-Path -LiteralPath $PnpmCli -PathType Leaf)) { throw 'Explicit isolated pnpm CLI is required' }
            $executable = 'node.exe'
            $arguments = @($PnpmCli) + $arguments
        }
        $executable = (Get-Command $executable -ErrorAction Stop).Source
        $argumentLine = ($arguments | ForEach-Object { '"' + $_.Replace('"', '\"') + '"' }) -join ' '
        $started = [DateTimeOffset]::UtcNow
        $process = Start-Process -FilePath $executable -ArgumentList $argumentLine -WorkingDirectory $directory -WindowStyle Hidden -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
        $null = $process.Handle
        $record.childPid = $process.Id
        $record.childStartedAt = $process.StartTime.ToUniversalTime().ToString('o')
        $record.childExecutable = $executable
        Save-Status
        while (!$process.WaitForExit(30000)) { Save-Status }
        $process.WaitForExit()
        $exitCode = $process.ExitCode
        if ($null -eq $exitCode) { throw 'Child exited without a confirmed exit code' }
        $result = [ordered]@{ id = $step.id; command = ($step.executable + ' ' + ($step.arguments -join ' ')); status = if ($exitCode -eq 0) { 'PASS' } else { 'FAIL' }; exitCode = $exitCode; seconds = [math]::Round(([DateTimeOffset]::UtcNow - $started).TotalSeconds, 2); stdout = $stdout; stderr = $stderr }
        $record.results = @($record.results | Where-Object { $_.id -ne $step.id }) + @($result)
        $record.childPid = $null
        Save-Status
        Write-Output ($result | ConvertTo-Json -Compress)
        if ($exitCode -ne 0 -and $StopOnFailure) { $record.state = 'failed'; Save-Status; return }
    }
    $record.state = if (@($record.results | Where-Object { $_.status -eq 'FAIL' }).Count) { 'failed' } else { 'completed' }
    $record.activeStep = $null
    Save-Status
} catch {
    $record.state = 'infrastructure_error'
    $record.error = $_.Exception.Message
    Save-Status
    throw
} finally { $lock.Dispose() }
