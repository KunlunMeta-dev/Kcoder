param([Parameter(Mandatory=$true)][string]$Request,[Parameter(Mandatory=$true)][string]$Owner,[switch]$ObserveIdle,[ValidateSet('RetireScope','RetireTasks','StopProcesses')][string]$Phase='RetireScope')
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$inputValue=Get-Content -LiteralPath $Request -Raw -Encoding UTF8|ConvertFrom-Json
if($inputValue.version -ne 1 -or $Owner -notmatch '^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$' -or $inputValue.owner -cne $Owner){throw 'Native fixture owner mismatch'}
$scope=$inputValue.nativeScope
if(!$scope){throw 'Recorded Native fixture scope required'}
$state=[IO.Path]::GetFullPath([string]$scope.stateDirectory).TrimEnd('\')
$root=[IO.Path]::GetFullPath([string]$inputValue.root).TrimEnd('\')
if([IO.Path]::GetDirectoryName($root) -ine $state -or ![IO.Path]::GetFullPath($Request).StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Native cleanup request escaped its owner'}
function Assert-Owned([string]$Path) {
 $full=[IO.Path]::GetFullPath($Path)
 if(!$full.StartsWith($state+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Native fixture path escaped its state'}
 $cursor=$full
 while($cursor.Length -ge $state.Length){
  if((Test-Path -LiteralPath $cursor) -and ((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Native fixture reparse point denied'}
  $cursor=[IO.Path]::GetDirectoryName($cursor)
 }
 return $full
}
$null=Assert-Owned $Request
$profile=Assert-Owned ([string]$scope.profile)
$workspace=Assert-Owned ([string]$scope.workspace)
function Plain([string]$Path){if($Path.StartsWith('\\?\')){return $Path.Substring(4)};return $Path}
function Has-PathArgument([string]$Arguments,[string]$Path) {
 foreach($value in @($Path,('\\?\'+$Path))){
  $escaped=[regex]::Escape($value)
  if([regex]::IsMatch($Arguments,'(?:^|\s)(?:"'+$escaped+'"|'+$escaped+')(?=\s|$)',[Text.RegularExpressions.RegexOptions]::IgnoreCase)){return $true}
 }
 return $false
}
$binary=Plain ([string]$scope.binary)
$supervisor=Plain ([string]$scope.supervisor)
if($binary -notmatch '^[A-Za-z]:\\' -or $supervisor -notmatch '^[A-Za-z]:\\'){throw 'Native fixture executable path invalid'}
function Owned-Processes {
 $name=[IO.Path]::GetFileName($binary).Replace("'","''")
 @(Get-CimInstance Win32_Process -Filter ("Name='"+$name+"'")|Where-Object {
  $_.Name -ieq [IO.Path]::GetFileName($binary) -and $_.ExecutablePath -and (Plain $_.ExecutablePath) -ieq $binary -and $_.CommandLine -and
  (Has-PathArgument $_.CommandLine $profile) -and (Has-PathArgument $_.CommandLine $workspace) -and
  $_.CommandLine -match '--internal-native-(user-service-manager|channel-scope-core)-v1'
 })
}
if($ObserveIdle){
 # Studio serves workspace RPCs through its own app-server child. Pin both the
 # private Electron owner and the workspace so another open room cannot be sampled.
 $receipt=Get-Content -LiteralPath (Assert-Owned $inputValue.receiptPath) -Raw -Encoding UTF8|ConvertFrom-Json
 if($receipt.owner -cne $Owner -or $receipt.phase -ne 'ready'){throw 'Private desktop is not ready for idle sampling'}
 $image=[IO.Path]::GetFileName($binary).Replace("'","''")
 $candidates=@(Get-CimInstance Win32_Process -Filter ("Name='"+$image+"'")|Where-Object {
   $_.ExecutablePath -and (Plain $_.ExecutablePath) -ieq $binary -and $_.CommandLine -match '(?:^|\s)app-server(?:\s|$)'
 })
 $ownedServers=@(foreach($candidate in $candidates){
   $ancestor=$candidate
   for($depth=0;$depth -lt 8 -and $ancestor.ParentProcessId;$depth++){
     $parent=Get-CimInstance Win32_Process -Filter ("ProcessId="+$ancestor.ParentProcessId)
     if(!$parent -or $parent.CreationDate -gt $ancestor.CreationDate){break}
     if($parent.ProcessId -eq $receipt.electron.pid){
       if($parent.ExecutablePath -and (Plain $parent.ExecutablePath) -ieq (Plain $receipt.electron.imagePath) -and
          [math]::Abs(($parent.CreationDate.ToUniversalTime().ToFileTimeUtc()-[long]$receipt.electron.creationTicks)) -lt 100000){$candidate}
       break
     }
     $ancestor=$parent
   }
 })
 $cores=@($ownedServers|Where-Object { Has-PathArgument $_.CommandLine $workspace })
 if(!$cores.Count -and $ownedServers.Count -eq 1 -and $ownedServers[0].CommandLine -notmatch '(?:^|\s)--cwd(?:=|\s)' -and
    $scope.defaultWorkspace -and [IO.Path]::GetFullPath($scope.defaultWorkspace) -ieq $workspace){
   $cores=$ownedServers
 }
 if($cores.Count -ne 1){throw "Expected one workspace app-server owned by the private desktop; matched $($cores.Count) of $($ownedServers.Count) owned servers, $($candidates.Count) candidates"}
 $original=$cores[0];$process=Get-Process -Id $original.ProcessId -ErrorAction Stop;$handle=$process.Handle
 if($process.HasExited -or [math]::Abs(($process.StartTime-$original.CreationDate).TotalSeconds) -gt .01){throw 'Original Native process identity changed'}
 $beforeCpu=$process.TotalProcessorTime.TotalSeconds;$clock=[Diagnostics.Stopwatch]::StartNew()
 Start-Sleep -Milliseconds 2000
 $after=Get-CimInstance Win32_Process -Filter ('ProcessId='+$original.ProcessId)
 $process.Refresh()
 if(!$after -or $process.HasExited -or $after.CreationDate -ne $original.CreationDate){throw 'Observed Core lifetime ended'}
 $elapsed=$clock.Elapsed.TotalSeconds
 @{owner=$Owner;observed=$true;coreCount=1;elapsedMs=$elapsed*1000;cpuSeconds=$process.TotalProcessorTime.TotalSeconds-$beforeCpu;readOperations=[long]$after.ReadOperationCount-[long]$original.ReadOperationCount;readBytes=[long]$after.ReadTransferCount-[long]$original.ReadTransferCount;writeOperations=[long]$after.WriteOperationCount-[long]$original.WriteOperationCount}|ConvertTo-Json -Compress
 return
}
$retired=@()
if($Phase -ne 'StopProcesses'){
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$service=New-Object -ComObject Schedule.Service
$service.Connect()
$folder=$service.GetFolder('\')
foreach($task in $folder.GetTasks(1)) {
 $definition=$task.Definition
 if($definition.Actions.Count -ne 1){continue}
 $action=$definition.Actions.Item(1)
 if(!$action.Arguments -or !(Has-PathArgument $action.Arguments $profile) -or !(Has-PathArgument $action.Arguments $workspace)){continue}
 if(!$action.Arguments.Contains('--internal-native-user-service-manager-v1')){continue}
 $principal=[string]$definition.Principal.UserId
 $actualSid=if($principal -match '^S-[0-9-]+$'){([Security.Principal.SecurityIdentifier]::new($principal)).Value}else{([Security.Principal.NTAccount]::new($principal)).Translate([Security.Principal.SecurityIdentifier]).Value}
 $image=Plain ([string]$action.Path)
 $carrier=$image -ieq $supervisor -and $action.Arguments.Contains('--kcoder-private-gui-carrier-v1') -and (Has-PathArgument $action.Arguments $binary)
 $direct=$image -ieq $binary
 if($task.Name -notmatch '^KCoder-Channel-[0-9a-f]{64}$' -or $actualSid -cne $sid -or $definition.Principal.LogonType -ne 3 -or $definition.Principal.RunLevel -ne 0 -or !($carrier -or $direct) -or (Plain ([string]$action.WorkingDirectory)) -ine $workspace){throw 'Original Native fixture task binding changed'}
 # Disable this exact owner before stopping it, so OS recovery cannot restart it.
 $task.Enabled=$false
 if($task.GetInstances(0).Count -gt 0){$task.Stop(0)}
 $folder.DeleteTask($task.Name,0)
 $retired+=$task.Name
}
if($Phase -eq 'RetireTasks'){
 @{owner=$Owner;tasksRetired=$true;retiredTasks=@($retired)}|ConvertTo-Json -Compress
 return
}
}
$stopped=@()
foreach($original in (Owned-Processes)) {
 $process=Get-Process -Id $original.ProcessId -ErrorAction SilentlyContinue
 if(!$process){continue}
 $handle=$process.Handle
 if($process.HasExited){continue}
 if([math]::Abs(($process.StartTime-$original.CreationDate).TotalSeconds) -gt .01){throw 'Original Native process identity changed'}
 $process.Kill()
 if(!$process.WaitForExit(5000)){throw 'Original Native process exit unconfirmed'}
 $stopped+=$original.ProcessId
}
$remaining=@(Owned-Processes|ForEach-Object{$_.ProcessId})
if($remaining.Count){throw 'Owned Native processes remain'}
if($Phase -eq 'StopProcesses'){
 @{owner=$Owner;processesRetired=$true;stoppedPids=@($stopped);remainingPids=@($remaining)}|ConvertTo-Json -Compress
 return
}
@{owner=$Owner;scopeRetired=$true;retiredTasks=@($retired);stoppedPids=@($stopped);remainingPids=@($remaining)}|ConvertTo-Json -Compress
