param([Parameter(Mandatory=$true)][string]$Root)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new()
$expected=Join-Path $env:LOCALAPPDATA 'KCoder-QA\release-2.0.27-e0378191'
if([IO.Path]::GetFullPath($Root) -ne $expected){throw 'Unexpected QA cleanup root'}

function Assert-OwnedTree([string]$Path) {
  $pending=[Collections.Generic.Queue[string]]::new()
  $pending.Enqueue($Path)
  while($pending.Count){
    $item=Get-Item -LiteralPath $pending.Dequeue() -Force
    if($item.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'QA tree contains a reparse point'}
    if($item.PSIsContainer){foreach($child in Get-ChildItem -LiteralPath $item.FullName -Force){$pending.Enqueue($child.FullName)}}
  }
}

$runs=@(Get-ChildItem -LiteralPath (Join-Path $Root 'runs') -Directory)
$processes=@(Get-CimInstance Win32_Process)
$tasks=@(Get-ScheduledTask)
foreach($run in $runs){
  Assert-OwnedTree $run.FullName
  $marker=Join-Path $run.FullName 'owner.txt'
  if(Test-Path -LiteralPath $marker){
    if([IO.File]::ReadAllText($marker) -ne $run.Name){throw 'QA run owner mismatch'}
  }else{throw 'Unknown unmarked QA run'}
  if($tasks | Where-Object {$_.TaskName -eq ('KCoder-Release-QA-'+$run.Name)}){throw 'QA scheduled task still exists'}
  if($processes | Where-Object {$_.CommandLine -and $_.CommandLine.Contains($run.FullName)}){throw 'QA runtime still references run'}
  $pidFile=Join-Path $run.FullName 'host.pid'
  $createdFile=Join-Path $run.FullName 'host.created'
  if((Test-Path $pidFile) -and (Test-Path $createdFile)){
    $owned=$processes | Where-Object {$_.ProcessId -eq [int][IO.File]::ReadAllText($pidFile)}
    if($owned -and $owned.CreationDate.ToUniversalTime().Ticks -eq [long][IO.File]::ReadAllText($createdFile)){throw 'Owned Electron is still alive'}
  }
}

foreach($run in $runs){Remove-Item -LiteralPath $run.FullName -Recurse -Force}
foreach($leaf in @('home','desktop-profile','workspace','tmp','downloads','field-cleanup-backup','source-guard-probe')){
  $path=Join-Path $Root $leaf
  if(Test-Path $path){Assert-OwnedTree $path;Remove-Item -LiteralPath $path -Recurse -Force}
}
$servers=Join-Path $Root 'servers.json'
if(Test-Path $servers){Remove-Item -LiteralPath $servers}
[pscustomobject]@{removedRuns=$runs.Count;remainingRuns=@(Get-ChildItem (Join-Path $Root 'runs') -Force).Count;retained=@('KCoder-Studio-Setup-2.0.27-win-x64.exe','rollback-2.0.26');personalHistoryRemoved=$false}|ConvertTo-Json -Compress
