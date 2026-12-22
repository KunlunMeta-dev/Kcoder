param([Parameter(Mandatory = $true)][string]$TestRoot)

$ErrorActionPreference = 'Stop'
$root = Join-Path (Resolve-Path -LiteralPath $TestRoot).Path ('round-contract-' + [guid]::NewGuid().ToString('N'))
$repository = Join-Path $root 'repository'
$state = Join-Path $root 'state'
$origin = Join-Path $root 'origin.git'
foreach ($directory in @($root, $repository, $state)) { New-Item -ItemType Directory -Path $directory | Out-Null }
git init --bare --quiet $origin
git init --quiet -b group-talk-windowstest $repository
git -C $repository config user.name 'Windows round fixture'
git -C $repository config user.email 'fixture@example.invalid'
git -C $repository commit --quiet --allow-empty -m 'Fixture source'
git -C $repository remote add origin $origin
git -C $repository push --quiet -u origin group-talk-windowstest
if ($LASTEXITCODE -ne 0) { throw 'Could not prepare the local Git fixture' }
$head = (git -C $repository rev-parse HEAD).Trim()
$tree = (git -C $repository rev-parse 'HEAD^{tree}').Trim()
$askpass = Join-Path $root 'unused-askpass.cmd'
[IO.File]::WriteAllText($askpass, '@exit /b 1')
$parameters = @{ Repository = $repository; StateRoot = $state; WorkerHost = 'unused.invalid'; WorkerRepository = 'unused'; WorkerStateRoot = 'unused'; WorkerNodeDirectory = 'unused'; AskPass = $askpass }
$control = Join-Path $PSScriptRoot 'windows-group-control.ps1'
$worker = Join-Path $PSScriptRoot 'windows-group-worker.ps1'
$steps = & $worker -Repository $repository -StateRoot $state -RunId fixture -ExpectedCommit $head -ListSteps | ConvertFrom-Json
if (@($steps).Count -ne 12 -or $steps[0].id -ne '01-fmt' -or $steps[-1].id -ne '12-vitest') { throw 'The requested twelve-step matrix changed' }
$status = @{ schemaVersion = 1; phase = 'idle'; branch = 'group-talk-windowstest'; runId = 'fixture'; baseCommit = $head; testedCommit = $head; testedTree = $tree; lastPublishedTree = $tree }
$status | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $state 'controller.json') -Encoding UTF8
& $control @parameters -Action Run
if (Test-Path -LiteralPath (Join-Path $state 'runs')) { throw 'An unchanged source tree started a duplicate round' }
Write-Output 'PASS unchanged source tree does not invoke SSH or start a duplicate round'
$run = Join-Path $state 'runs/fixture'
New-Item -ItemType Directory -Path $run -Force | Out-Null
$status.phase = 'awaiting_host_acceptance'
$status | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $state 'controller.json') -Encoding UTF8
$results = @(1..12 | ForEach-Object { @{ id = ('{0:d2}-fixture' -f $_); status = 'PASS' } })
@{ commit = $head; tree = $tree; results = $results } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $run 'status.json') -Encoding UTF8
@{ status = 'FAIL' } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $run 'host-result.json') -Encoding UTF8
$rejected = $false
try { & $control @parameters -Action Publish }
catch { $rejected = $_.Exception.Message -eq 'Successful receipt evidence is incomplete' }
if (!$rejected -or (git -C $repository rev-parse HEAD).Trim() -ne $head) { throw 'Failed host acceptance created a successful receipt' }
Write-Output 'PASS failed host acceptance cannot create or publish a successful receipt'
@{ status = 'PASS' } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $run 'host-result.json') -Encoding UTF8
$status | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $state 'controller.json') -Encoding UTF8
& $control @parameters -Action Publish
$receipt = (git -C $repository rev-parse HEAD).Trim()
if ((git -C $repository show -s --format=%s HEAD).Trim() -ne ('test(windows): ' + $head)) { throw 'Receipt title does not identify the tested base' }
git -C $repository diff-tree --exit-code ($receipt + '^') $receipt
if ($LASTEXITCODE -ne 0) { throw 'Receipt contains a source change' }
& $control @parameters -Action Publish
if ((git -C $repository rev-parse HEAD).Trim() -ne $receipt) { throw 'Retry created a duplicate receipt' }
Write-Output 'PASS successful receipt is empty, delivered and idempotent on retry'
$delivered = Get-Content -LiteralPath (Join-Path $state 'controller.json') -Raw | ConvertFrom-Json
$delivered.phase = 'publishing'
$delivered | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $state 'controller.json') -Encoding UTF8
& $control @parameters -Action Publish
if ((git -C $repository rev-parse HEAD).Trim() -ne $receipt) { throw 'Lost acknowledgement rewrote a delivered receipt' }
Write-Output 'PASS lost push acknowledgement reconciles the delivered receipt without rewriting history'

$delivered = Get-Content -LiteralPath (Join-Path $state 'controller.json') -Raw | ConvertFrom-Json
$delivered.phase = 'awaiting_host_acceptance'
$delivered.receiptCommit = $null
$delivered | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $state 'controller.json') -Encoding UTF8
& $control @parameters -Action Publish
git -C $repository merge-base --is-ancestor $receipt HEAD
if ($LASTEXITCODE -ne 0 -or (git -C $repository rev-parse HEAD).Trim() -eq $receipt) { throw 'An explicit retest amended delivered history instead of appending a receipt' }
$receipt = (git -C $repository rev-parse HEAD).Trim()
Write-Output 'PASS an explicit retest appends a receipt without amending delivered history'

[IO.File]::WriteAllText((Join-Path $repository 'source.txt'), 'next upstream source')
git -C $repository add source.txt
git -C $repository commit --quiet -m 'Fixture upstream source advance'
$upstream = (git -C $repository rev-parse HEAD).Trim()
[IO.File]::WriteAllText((Join-Path $repository 'windows.txt'), 'owned tested fix')
git -C $repository add windows.txt
git -C $repository commit --quiet -m 'fix(windows): fixture owned fix'
$fix = (git -C $repository rev-parse HEAD).Trim()
git -C $repository commit --quiet --allow-empty -m ('test(windows): ' + $head)
git -C $repository push --quiet origin group-talk-windowstest
if ($LASTEXITCODE) { throw 'Could not publish the queued-source fixture' }
$delivered = Get-Content -LiteralPath (Join-Path $state 'controller.json') -Raw | ConvertFrom-Json
$delivered | Add-Member -NotePropertyName ownedPublishedFixes -NotePropertyValue @($fix) -Force
$delivered | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $state 'controller.json') -Encoding UTF8
$snapshot = & $control @parameters -Action Inspect | ConvertFrom-Json
if (!$snapshot.changed -or $snapshot.sourceCommit -ne $upstream) { throw 'Queued source was confused with an owned fix or empty receipt' }
Write-Output 'PASS queued upstream source is selected behind owned fixes and empty receipts'

$delivered.lastPublishedSource = $upstream
$delivered.lastPublishedTree = $snapshot.tree
$delivered | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $state 'controller.json') -Encoding UTF8
[IO.File]::WriteAllText((Join-Path $repository 'windows.txt'), 'another unpublished owned fix')
git -C $repository add windows.txt
git -C $repository commit --quiet -m 'fix(windows): fixture follow-up only'
$snapshot = & $control @parameters -Action Inspect | ConvertFrom-Json
if ($snapshot.changed -or $snapshot.sourceCommit -ne $upstream) { throw 'An own fix triggered a source loop' }
Write-Output 'PASS an own follow-up fix cannot trigger an automatic source round'
Write-Output ('Fixture evidence: ' + $root)
