param([Parameter(Mandatory=$true)][string]$Config,[ValidateSet('baseline','install','case','cleanup')][string]$Mode)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$utf8=[Text.UTF8Encoding]::new($false)
$c=[IO.File]::ReadAllText($Config)|ConvertFrom-Json
$root=[IO.Path]::GetFullPath($c.root)
if([IO.File]::ReadAllText((Join-Path $root 'owner.txt')) -cne $c.owner){throw 'QA owner mismatch'}
if(!$root.StartsWith((Join-Path $env:LOCALAPPDATA 'KCoder-QA\release-2.0.28-b2376f13\runs\'),[StringComparison]::OrdinalIgnoreCase)){throw 'Invalid owned root'}
trap {
 [IO.File]::WriteAllText((Join-Path $root ('fatal-'+$Mode+'.json')),(ConvertTo-Json -InputObject @{error=$_.Exception.Message;line=$_.InvocationInfo.ScriptLineNumber} -Compress),$utf8)
 exit 1
}
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$registryPath='Software\KunlunMeta\KCoder Studio'
$registryValue='SelectedPrivateProfileV1'
function Save-Json($Path,$Value){[IO.File]::WriteAllText($Path,(ConvertTo-Json -InputObject $Value -Depth 14),$utf8)}
function Read-Preference {
 $key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($registryPath)
 try {if($key){return $key.GetValue($registryValue,$null)};return $null}finally{if($key){$key.Dispose()}}
}
function Clear-OwnedPreference {
 $value=Read-Preference
 if($null -eq $value){return}
 $p=$value|ConvertFrom-Json
 if(!$p.sourceDirectory.StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase) -and !$p.sourceDirectory.StartsWith($c.programDataRoot+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Refuse to remove unrelated preference'}
 $key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($registryPath,$true)
 try {if($key.GetValue($registryValue,$null) -cne $value){throw 'Concurrent preference changed'};$key.DeleteValue($registryValue,$false)}finally{$key.Dispose()}
}
function Set-OwnedPreference($Value) {
 if($null -ne (Read-Preference)){throw 'Refuse to overwrite existing preference'}
 $text=ConvertTo-Json -InputObject $Value -Depth 5 -Compress
 $key=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($registryPath)
 try {if($null -ne $key.GetValue($registryValue,$null)){throw 'Concurrent preference appeared'};$key.SetValue($registryValue,$text,[Microsoft.Win32.RegistryValueKind]::String)}finally{$key.Dispose()}
}
function Hash-File($Path){if(Test-Path -LiteralPath $Path){return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()};return $null}
function Read-SharedText($Path){
 $stream=[IO.FileStream]::new($Path,[IO.FileMode]::Open,[IO.FileAccess]::Read,([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
 $reader=[IO.StreamReader]::new($stream)
 try{return $reader.ReadToEnd()}finally{$reader.Dispose()}
}
function Personal-Baseline {
 $personalDirectory=Join-Path $env:USERPROFILE '.config\kcoder'
 $result=@()
 foreach($name in @('settings.json','credentials.json','settings.toml')){
  $path=Join-Path $personalDirectory $name
  $result+=@{name=$name;exists=(Test-Path -LiteralPath $path);sha256=(Hash-File $path)}
 }
 return $result
}
function Secure-Directory($Path,$Unsafe=$false){
 New-Item -ItemType Directory -Path $Path -Force|Out-Null
 $acl=[Security.AccessControl.DirectorySecurity]::new()
 $acl.SetOwner([Security.Principal.SecurityIdentifier]::new($sid))
 $acl.SetAccessRuleProtection($true,$false)
 $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
 if($Unsafe){$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'))}
 Set-Acl -LiteralPath $Path -AclObject $acl
}
function Directory-Facts($Path){
 $item=Get-Item -LiteralPath $Path -Force
 $acl=Get-Acl -LiteralPath $Path
 return @{path=$Path;owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value;sddl=$acl.Sddl;reparse=[bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint);files=@(Get-ChildItem -LiteralPath $Path -Force|ForEach-Object {$_.Name})}
}
function Installed-Identity {
 $manifest=Join-Path $c.install 'resources\kcoder-release-manifest.json'
 $m=[IO.File]::ReadAllText($manifest)|ConvertFrom-Json
 return @{version=(Get-Item (Join-Path $c.install 'kcoder-studio.exe')).VersionInfo.ProductVersion;commit=$m.packagingSource.commit;dirty=$m.packagingSource.dirty;versions=$m.versions;hostSha256=(Hash-File (Join-Path $c.install 'kcoder-studio.exe'));manifestSha256=(Hash-File $manifest);cliSha256=(Hash-File (Join-Path $c.install 'resources\bin\kcoder.exe'))}
}
function Owned-Rows($HostId){
 $rows=@(Get-CimInstance Win32_Process)
 $ids=[Collections.Generic.HashSet[int]]::new();[void]$ids.Add($HostId)
 do {$before=$ids.Count;foreach($row in $rows){if($ids.Contains([int]$row.ParentProcessId)){[void]$ids.Add([int]$row.ProcessId)}}}while($before -ne $ids.Count)
 return @($rows|Where-Object {$ids.Contains([int]$_.ProcessId)}|ForEach-Object {@{pid=$_.ProcessId;parent=$_.ParentProcessId;session=$_.SessionId;created=$_.CreationDate.ToUniversalTime().Ticks;path=$_.ExecutablePath;isGateway=[bool]($_.CommandLine -match 'gateway[\\/]dev-server\.mjs');isCli=[bool]($_.ExecutablePath -like '*\resources\bin\kcoder.exe')}})
}
if($Mode -eq 'baseline'){
 Save-Json (Join-Path $root 'baseline.json') @{personal=(Personal-Baseline);preferencePresent=($null -ne (Read-Preference));installed=(Installed-Identity);session=[Diagnostics.Process]::GetCurrentProcess().SessionId;sid=$sid}
 return
}
if($Mode -eq 'install'){
 $installer=Join-Path $c.parent 'KCoder-Studio-Setup-2.0.28-win-x64.exe'
 if((Hash-File $installer) -cne $c.installerSha256){throw 'Transferred installer SHA mismatch'}
 if(@(Get-CimInstance Win32_Process|Where-Object {$_.ExecutablePath -and $_.ExecutablePath.StartsWith($c.install,[StringComparison]::OrdinalIgnoreCase)}).Count){throw 'Installed app in use; do not stop another user process'}
 $backup=Join-Path $c.parent 'rollback-2.0.27'
 if(!(Test-Path -LiteralPath $backup)){
  & robocopy $c.install $backup /E /COPY:DAT /DCOPY:DAT /R:0 /W:0 /NFL /NDL /NJH /NJS|Out-Null
  if($LASTEXITCODE -gt 7){throw 'Rollback copy failed'}
 }elseif(!$c.reconciledRetry){throw 'Rollback destination already exists'}
 $rollbackHost=Hash-File (Join-Path $backup 'kcoder-studio.exe')
 if($rollbackHost -ne (Hash-File (Join-Path $c.install 'kcoder-studio.exe'))){throw 'Rollback host mismatch'}
 foreach($key in @(Get-ChildItem Env:|Where-Object {$_.Name -like 'KCODER_*'})) {[Environment]::SetEnvironmentVariable($key.Name,$null,'Process')}
 $env:KCODER_CONFIG_DIR=Join-Path $root 'install-home'
 $env:KCODER_STUDIO_DATA_DIR=Join-Path $root 'install-data'
 $env:KCODER_STUDIO_DESKTOP_USER_DATA_DIR=$env:KCODER_STUDIO_DATA_DIR
 Secure-Directory $env:KCODER_CONFIG_DIR
 Secure-Directory $env:KCODER_STUDIO_DATA_DIR
 $shortTemp=Join-Path $env:LOCALAPPDATA ('Temp\k28-'+$c.owner.Substring(0,8))
 if(Test-Path -LiteralPath $shortTemp){throw 'Short temporary directory collision'}
 Secure-Directory $shortTemp
 [IO.File]::WriteAllText((Join-Path $shortTemp 'owner.txt'),$c.owner,$utf8)
 Save-Json (Join-Path $root 'short-temp.json') @{path=$shortTemp;owner=$c.owner}
 $env:TEMP=$shortTemp;$env:TMP=$shortTemp
 $p=[Diagnostics.Process]::new();$p.StartInfo.FileName=$installer;$p.StartInfo.Arguments='/S';$p.StartInfo.UseShellExecute=$false
 [void]$p.Start();if(!$p.WaitForExit(240000)){throw 'Installer outcome unknown; reconcile process before retry'}
 Save-Json (Join-Path $root 'installation.json') @{exitCode=$p.ExitCode;installerSha256=(Hash-File $installer);installed=(Installed-Identity);rollbackHostSha256=$rollbackHost;signature=(Get-AuthenticodeSignature $installer|Select-Object Status,StatusMessage);session=[Diagnostics.Process]::GetCurrentProcess().SessionId;personalAfter=(Personal-Baseline);preferencePresent=($null -ne (Read-Preference));isolatedInstallerInputs=$true;temporaryDirectory=$shortTemp}
 return
}
if($Mode -eq 'cleanup'){
 Clear-OwnedPreference
 Save-Json (Join-Path $root 'postflight.json') @{personal=(Personal-Baseline);preferencePresent=($null -ne (Read-Preference));installed=(Installed-Identity)}
 return
}
if($Mode -ne 'case'){throw 'Unknown mode'}
$case=$c.case
$caseRoot=Join-Path $root $case.name
if(Test-Path -LiteralPath $caseRoot){throw 'Do not replay case root'}
Secure-Directory $caseRoot
foreach($leaf in @('unsafe','safe-home','profile','workspace','tmp')){Secure-Directory (Join-Path $caseRoot $leaf) ($leaf -eq 'unsafe')}
[IO.File]::WriteAllText((Join-Path $caseRoot 'unsafe\sentinel.txt'),$c.owner,$utf8)
$unsafe=Join-Path $caseRoot 'unsafe';$safe=Join-Path $caseRoot 'safe-home';$profile=Join-Path $caseRoot 'profile'
if($case.kind -eq 'legacy-installer'){
 if(Test-Path -LiteralPath $c.programDataRoot){throw 'ProgramData fixture collision'}
 Secure-Directory $c.programDataRoot
 [IO.File]::WriteAllText((Join-Path $c.programDataRoot 'owner.txt'),$c.owner,$utf8)
 $unsafe=Join-Path $c.programDataRoot 'unsafe'
 Secure-Directory $unsafe $true
 [IO.File]::WriteAllText((Join-Path $unsafe 'sentinel.txt'),$c.owner,$utf8)
}
$before=Directory-Facts $unsafe
foreach($key in @(Get-ChildItem Env:|Where-Object {$_.Name -like 'KCODER_*'})) {[Environment]::SetEnvironmentVariable($key.Name,$null,'Process')}
[Environment]::SetEnvironmentVariable($case.override,$unsafe,'Process')
if($case.kind -eq 'installer'){
 [Environment]::SetEnvironmentVariable($case.override,$safe,'Process')
 $env:KCODER_STUDIO_SERVERS_STORE=Join-Path $unsafe 'servers.json'
}
$env:KCODER_STUDIO_DATA_DIR=$profile;$env:KCODER_STUDIO_DESKTOP_USER_DATA_DIR=$profile
$env:KCODER_STUDIO_WORKSPACE=Join-Path $caseRoot 'workspace'
$env:KCODER_STUDIO_SERVERS='[]'
$env:TEMP=Join-Path $caseRoot 'tmp';$env:TMP=$env:TEMP
$prefBefore=Read-Preference
if($null -ne $prefBefore){throw 'Case requires vacant preference, do not overwrite'}
if($case.kind -eq 'legacy-installer'){
 try{
  $prepare=[Diagnostics.Process]::new();$prepare.StartInfo.FileName=Join-Path $c.install 'kcoder-studio.exe'
  $prepare.StartInfo.Arguments='--prepare-windows-startup';$prepare.StartInfo.UseShellExecute=$false
  [void]$prepare.Start();if(!$prepare.WaitForExit(60000)){throw 'Legacy installed preflight outcome unknown'}
  $selected=Read-Preference
  if(!$selected -or $prepare.ExitCode -ne 0){throw 'Legacy installer preflight failed'}
  $preference=$selected|ConvertFrom-Json
  $regular=Join-Path $env:USERPROFILE '.config\kcoder'
  if($preference.selectionSource -cne 'installer' -or $preference.sourceDirectory -ine $unsafe -or $preference.directory -ine $regular -or $preference.sourceDataKey -cne $case.inputKey){throw 'Unexpected legacy installer migration selection'}
  Save-Json (Join-Path $caseRoot 'result.json') @{status='passed';name=$case.name;session=[Diagnostics.Process]::GetCurrentProcess().SessionId;installedPackage=$true;sourceOnly=$false;actualInstalledExe=$true;preparationExit=$prepare.ExitCode;selectionAfter=$preference;personalAfter=(Personal-Baseline);before=$before;after=(Directory-Facts $unsafe);normalStartupOfPersonalDefaultPerformed=$false}
 }finally{Clear-OwnedPreference}
 return
}
if($case.cache){
 $dest=if($case.cache -eq 'legacy'){Join-Path $env:USERPROFILE '.config\kcoder'}else{$safe}
 if($case.cache -eq 'acl'){
  & icacls $safe /grant '*S-1-1-0:(OI)(CI)RX'|Out-Null
  if($LASTEXITCODE -ne 0){throw 'Owned ACL fixture change failed'}
 }
 $prefSid=if($case.cache -eq 'sid'){'S-1-5-21-1855621318-2231291525-1080999819-9999'}else{$sid}
 $preference=@{version=2;sid=$prefSid;sourceDirectory=$unsafe;directory=$dest;sourceDataKey=$case.inputKey;dataDirectory=$profile;serversStore=(Join-Path $profile 'servers.json');clearCatalogInputs=$false}
 if($case.cache -ne 'legacy'){$preference.selectionSource='installer'}
 Set-OwnedPreference $preference
 $prefBefore=Read-Preference
 Save-Json (Join-Path $caseRoot 'cache-fixture.json') @{sourceDirectory=$unsafe;directory=$dest;sourceDataKey=$case.inputKey;selectionSource=$preference.selectionSource;currentSid=$sid;preferenceSid=$prefSid;effectiveData=$profile;effectiveServersStore=(Join-Path $profile 'servers.json');effectiveServersInput='[]';matchingInputs=$true}
}
$installerPreparation=$null
if($case.kind -eq 'installer'){
 $preflight=[Diagnostics.Process]::new()
 $preflight.StartInfo.FileName=Join-Path $c.install 'kcoder-studio.exe'
 $preflight.StartInfo.Arguments='--prepare-windows-startup'
 $preflight.StartInfo.UseShellExecute=$false
 [void]$preflight.Start()
 if(!$preflight.WaitForExit(60000)){throw 'Installed preflight outcome unknown'}
 $selected=Read-Preference
 if($preflight.ExitCode -ne 0 -or !$selected){throw 'Installed preflight did not save recovery selection'}
 $parsed=$selected|ConvertFrom-Json
 if($parsed.selectionSource -cne 'installer' -or $parsed.directory -ine $safe -or $parsed.sourceDirectory -ine $safe -or $parsed.sourceDataKey -cne $case.inputKey){throw 'Unexpected installed preflight selection'}
 $installerPreparation=@{exitCode=$preflight.ExitCode;selection=$parsed;actualInstalledExe=$true}
}
$out=Join-Path $caseRoot 'stdout.log';$err=Join-Path $caseRoot 'stderr.log'
$args=@('--remote-debugging-address=127.0.0.1','--remote-debugging-port=0')
$p=Start-Process -FilePath (Join-Path $c.install 'kcoder-studio.exe') -ArgumentList $args -WorkingDirectory $env:KCODER_STUDIO_WORKSPACE -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
$hostCreated=(Get-CimInstance Win32_Process -Filter "ProcessId=$($p.Id)").CreationDate.ToUniversalTime().Ticks
Save-Json (Join-Path $caseRoot 'host.json') @{pid=$p.Id;created=$hostCreated;path=(Join-Path $c.install 'kcoder-studio.exe')}
$result=@{name=$case.name;override=$case.override;session=[Diagnostics.Process]::GetCurrentProcess().SessionId;hostPid=$p.Id;hostCreated=$hostCreated;installedPackage=$true;sourceOnly=$false;before=$before;status='running';nativeConfirmation=$false;gatewayObservedBeforeConfirmation=$false}
Save-Json (Join-Path $caseRoot 'result.json') $result
try {
 Add-Type -AssemblyName UIAutomationClient
 Add-Type -AssemblyName UIAutomationTypes
 Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class OwnedRecoveryWindow {
 delegate bool Child(IntPtr h,IntPtr l);
 [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h,Child callback,IntPtr l);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,StringBuilder text,int max);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h,StringBuilder text,int max);
 [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
 [DllImport("user32.dll",EntryPoint="SendMessageTimeoutW",CharSet=CharSet.Unicode)] static extern IntPtr Text(IntPtr h,uint m,UIntPtr w,string l,uint flags,uint timeout,out UIntPtr result);
 [DllImport("user32.dll",EntryPoint="SendMessageTimeoutW")] static extern IntPtr Send(IntPtr h,uint m,UIntPtr w,IntPtr l,uint flags,uint timeout,out UIntPtr result);
 public static void SelectFolder(IntPtr dialog,string path) {
  var edits=new List<IntPtr>();var buttons=new List<IntPtr>();var controls=new List<string>();
  EnumChildWindows(dialog,(h,l)=>{var b=new StringBuilder(256);GetClassName(h,b,256);controls.Add(b.ToString()+":"+GetDlgCtrlID(h));if(b.ToString()=="Edit" && GetDlgCtrlID(h)==1152)edits.Add(h);if(b.ToString()=="Button" && GetDlgCtrlID(h)==1)buttons.Add(h);return true;},IntPtr.Zero);
  if(edits.Count!=1 || buttons.Count!=1)throw new InvalidOperationException("Unique owned folder controls not found: "+string.Join(",",controls));
  UIntPtr result;if(Text(edits[0],12,UIntPtr.Zero,path,2,5000,out result)==IntPtr.Zero)throw new InvalidOperationException("Folder edit result unknown");
  var actual=new StringBuilder(32768);GetWindowText(edits[0],actual,actual.Capacity);
  if(!string.Equals(actual.ToString(),path,StringComparison.OrdinalIgnoreCase))throw new InvalidOperationException("Owned folder input readback mismatch");
  if(Send(buttons[0],245,UIntPtr.Zero,IntPtr.Zero,2,5000,out result)==IntPtr.Zero)throw new InvalidOperationException("Folder confirm result unknown");
 }
 public static void Command(IntPtr dialog,int command) {
  UIntPtr result;if(Send(dialog,1126,(UIntPtr)(uint)command,IntPtr.Zero,2,5000,out result)==IntPtr.Zero)throw new InvalidOperationException("Owned dialog result unknown");
 }
}
'@
 function Invoke-RecoveryAction($Element,$Dialog){
  $pattern=$null
  if($Element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)){$pattern.Invoke();return}
  $command=0
  $id=$Element.Current.AutomationId
  if($id -notmatch '^CommandButton_([0-9]+)$' -or ![int]::TryParse($Matches[1],[ref]$command) -or $command -le 0 -or $command -ge 65536){throw 'Native recovery action ID unavailable'}
  [OwnedRecoveryWindow]::Command([IntPtr]$Dialog.Current.NativeWindowHandle,$command)
 }
 $condition=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty,$p.Id)
 if($case.kind -eq 'installer'){
  $deadline=[DateTime]::UtcNow.AddSeconds(150)
  do{
   if($p.HasExited){throw 'Restored installer selection exited before ready'}
   $text=if(Test-Path $out){Read-SharedText $out}else{''}
   if($text -match 'KCoder Studio desktop ready:'){break}
   Start-Sleep -Milliseconds 500
  }while([DateTime]::UtcNow -lt $deadline)
  if($text -notmatch 'KCoder Studio desktop ready:'){throw 'Restored installer selection did not reach ready'}
  $result.installerPreparation=$installerPreparation
  $result.restoredWithoutDialog=$true
  $result.processesAtReady=Owned-Rows $p.Id
  $result.personalAfter=Personal-Baseline
  $result.selectionAfter=(Read-Preference|ConvertFrom-Json)
  $result.status='passed'
  return
 }
 $deadline=[DateTime]::UtcNow.AddSeconds(90);$dialog=$null
 do {
  $rows=Owned-Rows $p.Id
  if(@($rows|Where-Object {$_.isGateway -or $_.isCli}).Count){$result.gatewayObservedBeforeConfirmation=$true}
  $windows=@([Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children,$condition))
  foreach($w in $windows){if($w.Current.Name -match 'Recover KCoder|KCoder.*启动数据'){$dialog=$w;break}}
  if($dialog -or $p.HasExited){break};Start-Sleep -Milliseconds 200
 }while([DateTime]::UtcNow -lt $deadline)
 if(!$dialog){throw 'Real recovery confirmation not found'}
 $result.nativeConfirmation=$true
 $controls=@($dialog.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition)|ForEach-Object {@{name=$_.Current.Name;type=$_.Current.ControlType.ProgrammaticName;id=$_.Current.AutomationId}})
 $result.dialog=@{title=$dialog.Current.Name;handle=$dialog.Current.NativeWindowHandle;controls=$controls}
 $result.processesAtConfirmation=$rows
 Save-Json (Join-Path $caseRoot 'result.json') $result
 if($result.gatewayObservedBeforeConfirmation){throw 'Gateway/CLI started before recovery confirmation'}
 $buttonCondition=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Button)
 $buttons=@($dialog.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition))
 if($case.kind -eq 'interactive'){
  $choose=@($buttons|Where-Object {$_.Current.Name -match 'Choose an existing private profile|选择已有私有配置'})
  if($choose.Count -ne 1){throw 'Exact choose-existing profile button not found'}
  Invoke-RecoveryAction $choose[0] $dialog
  $picker=$null;$deadline=[DateTime]::UtcNow.AddSeconds(20)
  do{
   $windows=@([Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children,$condition))
   $picker=@($windows|Where-Object {$_.Current.Name -match 'Choose this account|选择此账户'})|Select-Object -First 1
   if($picker){break};Start-Sleep -Milliseconds 200
  }while([DateTime]::UtcNow -lt $deadline)
  if(!$picker){throw 'Owned existing-profile folder picker not found'}
  [OwnedRecoveryWindow]::SelectFolder([IntPtr]$picker.Current.NativeWindowHandle,$safe)
  $deadline=[DateTime]::UtcNow.AddSeconds(150)
  do{
   if($p.HasExited){throw 'Interactive private startup exited before ready'}
   $text=if(Test-Path $out){Read-SharedText $out}else{''}
   if($text -match 'KCoder Studio desktop ready:'){break};Start-Sleep -Milliseconds 500
  }while([DateTime]::UtcNow -lt $deadline)
  if($text -notmatch 'KCoder Studio desktop ready:'){throw 'Interactive selected startup did not reach ready'}
  $selected=Read-Preference
  if(!$selected){throw 'Interactive recovery selection not saved'}
  $parsed=$selected|ConvertFrom-Json
  if($parsed.selectionSource -cne 'interactive' -or $parsed.directory -ine $safe -or $parsed.sourceDirectory -ine $unsafe -or $parsed.sourceDataKey -cne $case.inputKey){throw 'Unexpected interactive recovery selection'}
  $result.selectionAfter=$parsed
  $result.processesAtReady=Owned-Rows $p.Id
  $result.personalAfter=Personal-Baseline
  $result.status='passed'
  return
 }
 $quit=@($buttons|Where-Object {$_.Current.Name -match '^(Quit|退出)$'})
 if($quit.Count -ne 1){throw 'Exact recovery cancel button not found'}
 $result.cancelAction='started';Save-Json (Join-Path $caseRoot 'result.json') $result
 Invoke-RecoveryAction $quit[0] $dialog
 $result.cancelAction='completed'
 if(!$p.WaitForExit(20000)){throw 'Owned host did not exit after cancel'}
 $result.hostExitCode=$p.ExitCode
 $result.after=Directory-Facts $unsafe
 $result.originalDirectoryPreserved=($result.before.sddl -ceq $result.after.sddl -and @($result.after.files).Count -eq 1 -and [IO.File]::ReadAllText((Join-Path $unsafe 'sentinel.txt')) -ceq $c.owner)
 $result.preferenceUnchanged=((Read-Preference) -ceq $prefBefore)
 $result.personalAfter=Personal-Baseline
 if(!$result.originalDirectoryPreserved -or !$result.preferenceUnchanged){throw 'Recovery cancel changed protected input'}
 $result.status='passed'
}catch{$result.status='failed';$result.error=$_.Exception.Message;throw}finally{
 Save-Json (Join-Path $caseRoot 'result.json') $result
 if(!$p.HasExited){$current=Get-CimInstance Win32_Process -Filter "ProcessId=$($p.Id)";if($current.CreationDate.ToUniversalTime().Ticks -eq $hostCreated){& taskkill /PID $p.Id /T /F|Out-Null}}
 Clear-OwnedPreference
}
