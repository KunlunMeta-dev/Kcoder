param(
    [Parameter(Mandatory = $true)][string]$Repository,
    [Parameter(Mandatory = $true)][string]$StateRoot,
    [Parameter(Mandatory = $true)][string]$WorkerHost,
    [Parameter(Mandatory = $true)][string]$WorkerRepository,
    [Parameter(Mandatory = $true)][string]$WorkerStateRoot,
    [Parameter(Mandatory = $true)][string]$WorkerNodeDirectory,
    [Parameter(Mandatory = $true)][string]$AskPass,
    [ValidateSet('Run', 'Publish', 'Watch', 'Inspect')][string]$Action = 'Run',
    [string]$Branch = 'group-talk-windowstest',
    [string]$RunId,
    [string]$BaseCommit,
    [string]$ExpectedCommit,
    [ValidateSet('fast', 'slow')][string]$Stage = 'fast',
    [string]$ReceiptMessage,
    [switch]$FinalizeFailure,
    [switch]$Resume,
    [switch]$ContinueOnFailure,
    [string[]]$Steps = @(),
    [int]$PollSeconds = 1800,
    [switch]$WaitBeforeCheck
)

$ErrorActionPreference = 'Stop'
if ($Action -eq 'Watch') { throw 'Git polling is disabled. Use the successful-push event bridge and one pinned Run per stage.' }
if ($ExpectedCommit -and $ExpectedCommit -notmatch '^[0-9a-f]{40}$') { throw 'Invalid pinned source commit' }
if ($Action -eq 'Run' -and !$Steps.Count) { throw 'Select explicit fast or slow steps from windows-group-stages.mjs' }
$Repository = (Resolve-Path -LiteralPath $Repository).Path
$StateRoot = (Resolve-Path -LiteralPath $StateRoot).Path
if ($Branch -notmatch '^[a-zA-Z0-9_/-]+$' -or $PollSeconds -lt 5 -or $PollSeconds -gt 1800) { throw 'Invalid controller parameters' }
if (@($Steps | Where-Object { $_ -notmatch '^[0-9]{2}-[a-z-]+$' }).Count) { throw 'Invalid step selector' }
Set-Location -LiteralPath $Repository
if ((git branch --show-current).Trim() -ne $Branch) { throw 'Controller must use the requested branch' }
$env:GIT_ASKPASS = (Resolve-Path -LiteralPath $AskPass).Path
$env:GIT_TERMINAL_PROMPT = '0'
$env:GCM_INTERACTIVE = 'never'
$lock = [IO.File]::Open((Join-Path $StateRoot 'controller.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
$statePath = Join-Path $StateRoot 'controller.json'
$state = @{ schemaVersion = 1; phase = 'idle'; branch = $Branch; runId = $null; baseCommit = $null; testedCommit = $null; testedTree = $null; lastPublishedTree = $null; lastPublishedSource = $null; ownedPublishedFixes = @(); receiptCommit = $null }
if (Test-Path -LiteralPath $statePath) {
    $previous = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
    foreach ($property in $previous.PSObject.Properties) { $state[$property.Name] = $property.Value }
}
function Save-Control {
    $state.updatedAt = [DateTimeOffset]::UtcNow.ToString('o')
    $temporary = $statePath + '.new'
    [IO.File]::WriteAllText($temporary, ($state | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
    if (Test-Path -LiteralPath $statePath) { [IO.File]::Replace($temporary, $statePath, [System.Management.Automation.Language.NullString]::Value) }
    else { [IO.File]::Move($temporary, $statePath) }
}
function Git-Checked {
    param([string[]]$Arguments)
    $output = & git -c credential.helper= @Arguments
    if ($LASTEXITCODE -ne 0) { throw ('Git operation failed: ' + ($Arguments -join ' ')) }
    $output
}
function Quote-Remote([string]$Value) { "'" + $Value.Replace("'", "''") + "'" }
function Invoke-Remote([string]$Code) {
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Code))
    & ssh -o BatchMode=yes -o ConnectTimeout=8 -o ServerAliveInterval=20 -o ServerAliveCountMax=4 $WorkerHost powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand $encoded
    if ($LASTEXITCODE -ne 0) { throw 'Worker SSH command failed; reconcile its persisted status before retrying' }
}
function Copy-Checked([string]$From, [string]$To) {
    & scp -q -o BatchMode=yes -o ConnectTimeout=8 $From $To
    if ($LASTEXITCODE -ne 0) { throw 'Round artifact transfer failed' }
}
function Assert-Clean {
    $changes = @(Git-Checked @('status', '--porcelain', '--untracked-files=no') | Where-Object { $_.Trim().Length -gt 0 })
    if ($changes.Count) { throw ('Commit or preserve controller changes before starting a round: ' + ($changes -join ', ')) }
}
function Get-SourceSnapshot {
    $source = $null
    foreach ($line in @(Git-Checked @('log', '-1000', '--format=%H%x09%s', ('refs/remotes/origin/' + $Branch)))) {
        $parts = $line -split "`t", 2
        if ($parts[1].StartsWith('test(windows):')) {
            & git diff-tree --quiet ($parts[0] + '^') $parts[0]
            if ($LASTEXITCODE -eq 0) { continue }
        }
        $source = $parts[0]
        break
    }
    if (!$source) { throw 'Could not identify an upstream source commit in the latest 1000 commits' }
    $head = if ($ExpectedCommit) { $ExpectedCommit } else { $source }
    Git-Checked @('merge-base', '--is-ancestor', $head, ('refs/remotes/origin/' + $Branch)) | Out-Null
    $tree = (Git-Checked @('rev-parse', ($head + '^{tree}'))).Trim()
    [pscustomobject]@{ commit = $head; tree = $tree; sourceCommit = $source; changed = ($tree -ne $state.lastPublishedTree -and $source -ne $state.lastPublishedSource) }
}
function Record-OwnedFixes {
    $owned = @(Git-Checked @('log', ('refs/remotes/origin/' + $Branch + '..HEAD'), '--format=%H%x09%s') | Where-Object { $_ -match "^[0-9a-f]{40}`tfix\(windows\): " } | ForEach-Object { ($_ -split "`t", 2)[0] })
    $state.ownedPublishedFixes = @(@($state.ownedPublishedFixes) + $owned | Sort-Object -Unique)
}
function Wait-NextCheck {
    $next = [DateTimeOffset]::UtcNow.AddSeconds($PollSeconds)
    $state.phase = 'watching'; $state.pollSeconds = $PollSeconds
    $state.controllerPid = $PID
    $state.controllerStartedAt = (Get-Process -Id $PID).StartTime.ToUniversalTime().ToString('o')
    $state.nextCheckAt = $next.ToString('o'); Save-Control
    while ([DateTimeOffset]::UtcNow -lt $next) {
        $remaining = [math]::Ceiling(($next - [DateTimeOffset]::UtcNow).TotalSeconds)
        if ($remaining -gt 0) { Start-Sleep -Seconds ([math]::Min(30, $remaining)) }
    }
}
function Start-Round {
    Assert-Clean
    if (!$Resume) { Git-Checked @('pull', '--rebase', 'origin', $Branch) | Out-Host }
    $snapshot = Get-SourceSnapshot
    $head = $snapshot.commit
    $tree = $snapshot.tree
    if ($Stage -eq 'fast' -and $ExpectedCommit -and !$Resume -and $head -ne $snapshot.sourceCommit) { throw 'Upstream advanced before fast stage; create a new latest-source plan' }
    if (!$Resume -and !$ExpectedCommit -and !$snapshot.changed) { return $false }
    $id = if ($RunId) { $RunId } else { [DateTimeOffset]::UtcNow.ToString('yyyyMMddTHHmmssZ') + '-' + $head.Substring(0, 10) }
    if ($id -notmatch '^[a-zA-Z0-9_.-]+$') { throw 'Invalid run ID' }
    $base = if ($BaseCommit) { $BaseCommit } elseif ($Resume) { $state.baseCommit } else { $head }
    if ($base -notmatch '^[0-9a-f]{40}$') { throw 'Invalid base commit' }
    if ($base -ne $head) { throw 'The receipt source must be the actual pinned source commit' }
    $run = Join-Path $StateRoot ('runs/' + $id)
    New-Item -ItemType Directory -Path $run -Force | Out-Null
    $state.runId = $id; $state.baseCommit = $base; $state.testedCommit = $head; $state.testedTree = $tree; $state.phase = 'synchronizing'; $state.error = $null; $state.receiptCommit = $null
    $state.stage = $Stage
    $state.steps = @($Steps)
    Save-Control
    $bundle = Join-Path $run 'source.bundle'
    Git-Checked @('bundle', 'create', $bundle, ('refs/heads/' + $Branch)) | Out-Host
    $bundleHash = (Get-FileHash -LiteralPath $bundle -Algorithm SHA256).Hash
    $remoteBundle = $WorkerStateRoot.TrimEnd('/') + '/transfer/' + $id + '.bundle'
    Copy-Checked $bundle ($WorkerHost + ':' + $remoteBundle)
    Copy-Checked (Join-Path $PSScriptRoot 'windows-group-worker.ps1') ($WorkerHost + ':' + $WorkerStateRoot.TrimEnd('/') + '/tools/windows-group-worker.ps1')
    $remote = @'
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$repo=__REPO__
$bundle=__BUNDLE__
$synchronizationLock=[IO.File]::Open((Join-Path __STATE__ 'worker.lock'),'OpenOrCreate','ReadWrite','None')
try {
if((Get-FileHash -LiteralPath $bundle -Algorithm SHA256).Hash -ne '__HASH__'){throw 'Bundle hash mismatch'}
$changes=@(git -C $repo status --porcelain --untracked-files=no | Where-Object { $_.Trim().Length -gt 0 })
if($changes.Count){throw ('Worker checkout has changes: ' + ($changes -join ', '))}
git -C $repo fetch $bundle __BRANCH__
if($LASTEXITCODE){exit $LASTEXITCODE}
git -C $repo checkout --detach __COMMIT__
if($LASTEXITCODE){exit $LASTEXITCODE}
} finally {$synchronizationLock.Dispose()}
& __RUNNER__ -Repository $repo -StateRoot __STATE__ -RunId __RUN__ -ExpectedCommit __COMMIT__ -NodeDirectory __NODE__ -PnpmCli __PNPM__ __STOP__ __RESUME__ __STEPS__
'@
    $remote = $remote.Replace('__REPO__', (Quote-Remote $WorkerRepository)).Replace('__BUNDLE__', (Quote-Remote $remoteBundle)).Replace('__HASH__', $bundleHash).Replace('__BRANCH__', (Quote-Remote $Branch)).Replace('__COMMIT__', (Quote-Remote $head)).Replace('__RUNNER__', (Quote-Remote ($WorkerStateRoot.TrimEnd('/') + '/tools/windows-group-worker.ps1'))).Replace('__STATE__', (Quote-Remote $WorkerStateRoot)).Replace('__RUN__', (Quote-Remote $id)).Replace('__NODE__', (Quote-Remote $WorkerNodeDirectory)).Replace('__PNPM__', (Quote-Remote ($WorkerStateRoot.TrimEnd('/') + '/tools/pnpm/bin/pnpm.cjs'))).Replace('__RESUME__', $(if ($Resume) { '-Resume' } else { '' }))
    $remote = $remote.Replace('__STOP__', $(if ($ContinueOnFailure) { '' } else { '-StopOnFailure' }))
    $remote = $remote.Replace('__STEPS__', $(if ($Steps.Count) { '-Steps ' + (($Steps | ForEach-Object { Quote-Remote $_ }) -join ',') } else { '' }))
    $state.phase = 'testing'; Save-Control
    try { Invoke-Remote $remote | Tee-Object -FilePath (Join-Path $run 'worker.log') | Out-Host }
    finally {
        $remoteRun = $WorkerHost + ':' + $WorkerStateRoot.TrimEnd('/') + '/runs/' + $id
        Copy-Checked ($remoteRun + '/status.json') ($run + '/')
        Copy-Checked ($remoteRun + '/*.log') ($run + '/')
    }
    $result = Get-Content -LiteralPath (Join-Path $run 'status.json') -Raw | ConvertFrom-Json
    if ($result.commit -ne $head -or $result.tree -ne $tree) { throw 'Worker evidence does not match the submitted source' }
    $state.phase = if ($result.state -eq 'completed' -and @($result.results).Count -eq $Steps.Count) {
        if ($Stage -eq 'fast') { 'fast_completed' } else { 'awaiting_host_acceptance' }
    } else { 'needs_repair' }
    Save-Control
    return $true
}
function Publish-Round {
    Assert-Clean
    if (!$ReceiptMessage) { throw 'A validated staged JSON receipt message is required' }
    $receiptText = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $ReceiptMessage).Path).Replace("`r`n", "`n")
    $framing = [regex]::Match($receiptText, '\Atest\(windows\): ([0-9a-f]{40})\n\n```json\n(.*?)\n```\n', 'Singleline')
    if (!$framing.Success) { throw 'Receipt title and first JSON paragraph must have strict framing' }
    $summary = $framing.Groups[2].Value | ConvertFrom-Json
    if ($summary.receiptVersion -ne 1 -or $summary.stage -ne $Stage -or $summary.testedCommit -ne $state.testedCommit -or $summary.testedTree -ne $state.testedTree -or $framing.Groups[1].Value -ne $state.baseCommit) { throw 'Receipt stage/source/tree mismatch' }
    if (@($summary.steps | Where-Object { $_.status -notin @('PASS', 'FAIL', 'NOT_RUN', 'SKIPPED') }).Count) { throw 'Invalid receipt status' }
    if ($Stage -eq 'fast' -and $null -ne $summary.clippyNewDiagnostics) { throw 'Fast Clippy count must be null' }
    # Shared/product proposals must never be accidentally published with a receipt.
    Git-Checked @('fetch', 'origin', $Branch) | Out-Host
    $unpublishedPaths = @(Git-Checked @('log', ('refs/remotes/origin/' + $Branch + '..HEAD'), '--format=', '--name-only'))
    if (@($unpublishedPaths | Where-Object { $_ }).Count) { throw 'Publish verified fixes separately before sending a staged receipt' }
    if ($state.phase -in @('idle', 'publishing') -and $state.receiptCommit) {
        Git-Checked @('fetch', 'origin', $Branch) | Out-Host
        & git merge-base --is-ancestor $state.receiptCommit FETCH_HEAD
        if ($LASTEXITCODE -notin @(0, 1)) { throw 'Could not reconcile the pending receipt with remote history' }
        if ($LASTEXITCODE -eq 0) {
            $state.lastPublishedTree = $state.testedTree; $state.lastPublishedSource = $state.baseCommit; $state.phase = 'idle'; Save-Control
            Write-Output ('Receipt already delivered ' + $state.receiptCommit)
            return
        }
        if ($state.phase -eq 'idle') { throw 'Previously delivered receipt is no longer on the remote branch' }
    }
    $run = Join-Path $StateRoot ('runs/' + $state.runId)
    $result = Get-Content -LiteralPath (Join-Path $run 'status.json') -Raw | ConvertFrom-Json
    if ($result.commit -ne $state.testedCommit -or $result.tree -ne $state.testedTree) { throw 'Round evidence identity mismatch' }
    $hostPath = Join-Path $run 'host-result.json'
    if ($state.ContainsKey('steps') -and (($state.steps -join ',') -cne (@($summary.steps | ForEach-Object { $_.id }) -join ','))) { throw 'Receipt must cover every selected stage step in order' }
    if ($summary.host.status -notin @('PASS', 'FAIL', 'NOT_RUN', 'SKIPPED') -or @($summary.host.suites.PSObject.Properties | Where-Object { $_.Value -notin @('PASS', 'FAIL', 'NOT_RUN', 'SKIPPED') }).Count) { throw 'Invalid host receipt status' }
    foreach ($step in $summary.steps) {
        $actual = @($result.results | Where-Object { $_.id -eq $step.id })
        if ($actual.Count -eq 0) {
            if ($step.status -ne 'NOT_RUN') { throw 'Unexecuted step cannot be reported as completed' }
        } elseif ($actual.Count -ne 1 -or $actual[0].status -ne $step.status -or $actual[0].seconds -ne $step.seconds) {
            throw 'Receipt differs from actual worker step evidence'
        }
    }
    if ($summary.host.status -eq 'PASS' -or @($summary.host.suites.PSObject.Properties | Where-Object { $_.Value -eq 'PASS' }).Count) {
        if (!(Test-Path -LiteralPath $hostPath)) { throw 'Passing host claims require source-matching actual host evidence' }
        $hostResult = Get-Content -LiteralPath $hostPath -Raw | ConvertFrom-Json
        if ($hostResult.commit -ne $state.testedCommit -or $hostResult.tree -ne $state.testedTree) { throw 'Host evidence source mismatch' }
    }
    # Refresh before composing publication IDs; the immutable worker evidence remains pinned.
    Git-Checked @('pull', '--rebase', 'origin', $Branch) | Out-Host
    Record-OwnedFixes
    $title = 'test(windows): ' + $state.baseCommit
    $existingReceipt = $false
    if ((Git-Checked @('show', '-s', '--format=%s', 'HEAD')).Trim() -eq $title) {
        & git merge-base --is-ancestor HEAD ('refs/remotes/origin/' + $Branch)
        if ($LASTEXITCODE -notin @(0, 1)) { throw 'Could not verify whether the existing receipt is already published' }
        $existingReceipt = $LASTEXITCODE -ne 0
    }
    $publicationParent = (Git-Checked @('rev-parse', $(if ($existingReceipt) { 'HEAD^' } else { 'HEAD' }))).Trim()
    if ($existingReceipt) { Git-Checked @('diff-tree', '--exit-code', 'HEAD^', 'HEAD') | Out-Host }
    $message = [Collections.Generic.List[string]]::new()
    $message.Add('test(windows): ' + $state.baseCommit)
    $message.Add('')
    $message.Add('Windows x86_64 round ' + $state.runId)
    $message.Add('Tested commit: ' + $result.commit)
    $message.Add('Tested tree: ' + $result.tree)
    $message.Add('Publication parent (queued source may be untested): ' + $publicationParent)
    $message.Add('Environment: ' + ($result.environment | ConvertTo-Json -Compress))
    $message.Add('')
    foreach ($number in 1..12) {
        $prefix = '{0:d2}-' -f $number
        $entry = @($result.results | Where-Object { $_.id.StartsWith($prefix) })
        if ($entry.Count -eq 0) { $message.Add($prefix + ' NOT RUN - preceding failure or missing prerequisite'); continue }
        $entry = $entry[0]
        $message.Add($entry.status + ' ' + $entry.command + ' [exit=' + $entry.exitCode + ', seconds=' + $entry.seconds + ']')
        foreach ($suffix in @('stdout', 'stderr')) {
            $file = Join-Path $run ($entry.id + '.' + $suffix + '.log')
            if (!(Test-Path -LiteralPath $file)) { continue }
            $log = @(Get-Content -LiteralPath $file)
            if ($entry.status -eq 'FAIL') {
                foreach ($line in ($log | Where-Object { $_ -match '^test .*FAILED|^---- .* stdout ----' })) { $message.Add($line) }
                foreach ($line in ($log | Select-Object -First 40)) { $message.Add($line) }
                $message.Add('[... last 60 lines ...]')
                foreach ($line in ($log | Select-Object -Last 60)) { $message.Add($line) }
            }
            else { foreach ($line in ($log | Where-Object { $_ -match 'test result:|ignored|skipp|developer mode|symlink.*privilege' } | Select-Object -Last 14)) { $message.Add($line) } }
        }
    }
    $message.Add('')
    $message.Add('Fix commits:')
    foreach ($line in @(Git-Checked @('log', ($state.baseCommit + '..' + $publicationParent), '--grep=^fix(windows): ', '--format=%H %s'))) { $message.Add($line) }
    if (Test-Path -LiteralPath $hostPath) { $message.Add('Host acceptance: ' + (Get-Content -LiteralPath $hostPath -Raw)) }
    else { $message.Add('Host acceptance: NOT RUN; matrix or infrastructure prerequisites remain unresolved.') }
    $notesPath = Join-Path $run 'notes.txt'
    if (Test-Path -LiteralPath $notesPath) { $message.Add((Get-Content -LiteralPath $notesPath -Raw)) }
    $messageFile = Join-Path $run 'receipt-message.txt'
    # Use the already validated JSON-first staged message. Legacy detail assembly
    # above is retained for reading old runs, not as the publication format.
    $message.Clear()
    foreach ($line in ($receiptText -split "`n")) { $message.Add($line) }
    [IO.File]::WriteAllText($messageFile, ($message -join "`n"), [Text.UTF8Encoding]::new($false))
    $state.phase = 'publishing'; Save-Control
    if ($existingReceipt) { Git-Checked @('commit', '--amend', '--allow-empty', '-F', $messageFile) | Out-Host }
    else { Git-Checked @('commit', '--allow-empty', '-F', $messageFile) | Out-Host }
    $beforePull = (Git-Checked @('rev-parse', 'HEAD')).Trim()
    if ((Git-Checked @('show', '-s', '--format=%s', 'HEAD')).Trim() -cne $title) { throw 'Invalid receipt subject; publication stopped before push' }
    Git-Checked @('pull', '--rebase', 'origin', $Branch) | Out-Host
    $receipt = (Git-Checked @('rev-parse', 'HEAD')).Trim()
    if ((Git-Checked @('show', '-s', '--format=%s', $receipt)).Trim() -ne $title) { throw 'Receipt moved unexpectedly during rebase' }
    Git-Checked @('diff-tree', '--exit-code', ($receipt + '^'), $receipt) | Out-Host
    if ($receipt -ne $beforePull) {
        & git merge-base --is-ancestor $receipt ('refs/remotes/origin/' + $Branch)
        if ($LASTEXITCODE -ne 1) { throw 'Rebase did not leave a verified unpublished receipt; preserve history and reconcile before retrying' }
        # Only an unpublished receipt can be rebased here. Preserve both tested
        # and final publication IDs without rewriting a delivered commit.
        Record-OwnedFixes
        $message.Add('Final publication fix IDs after concurrent upstream advancement:')
        foreach ($line in @(Git-Checked @('log', ($state.baseCommit + '..HEAD^'), '--grep=^fix(windows): ', '--format=%H %s'))) { $message.Add($line) }
        [IO.File]::WriteAllText($messageFile, ($message -join "`n"), [Text.UTF8Encoding]::new($false))
        Git-Checked @('commit', '--amend', '--allow-empty', '-F', $messageFile) | Out-Host
        $receipt = (Git-Checked @('rev-parse', 'HEAD')).Trim()
    }
    if ((Git-Checked @('show', '-s', '--format=%s', $receipt)).Trim() -ne ('test(windows): ' + $state.baseCommit)) { throw 'Receipt moved unexpectedly during rebase' }
    Git-Checked @('diff-tree', '--exit-code', ($receipt + '^'), $receipt) | Out-Host
    $state.receiptCommit = $receipt; Save-Control
    Git-Checked @('push', 'origin', $Branch) | Out-Host
    $remoteHead = (Git-Checked @('ls-remote', 'origin', ('refs/heads/' + $Branch)) -split '\s+')[0]
    if ($remoteHead -ne $receipt) {
        Git-Checked @('fetch', 'origin', $Branch) | Out-Host
        & git merge-base --is-ancestor $receipt FETCH_HEAD
        if ($LASTEXITCODE -ne 0) { throw 'Receipt has not been verified on the remote branch' }
    }
    $state.lastPublishedTree = $state.testedTree; $state.lastPublishedSource = $state.baseCommit; $state.phase = 'idle'; Save-Control
    Write-Output ('Published receipt ' + $receipt)
}
try {
    if ($Action -eq 'Inspect') { Get-SourceSnapshot | ConvertTo-Json -Compress }
    elseif ($Action -eq 'Publish') { Publish-Round }
    elseif ($Action -eq 'Run') { $null = Start-Round }
    else {
        if ($WaitBeforeCheck) { Wait-NextCheck }
        while ($true) {
            $changed = Start-Round
            if ($changed) { break }
            Wait-NextCheck
        }
    }
} catch {
    $state.error = $_.Exception.Message
    if ($state.phase -ne 'publishing') { $state.phase = 'attention' }
    Save-Control
    throw
} finally { $lock.Dispose() }
