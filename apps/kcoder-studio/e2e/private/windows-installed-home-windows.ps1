param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Owner,[Parameter(Mandatory=$true)][int]$TargetPid,[switch]$DismissInstallerError)
$ErrorActionPreference='Stop'
if([IO.File]::ReadAllText((Join-Path $Root 'owner.txt')) -cne $Owner){throw 'Owner mismatch'}
trap {
 [IO.File]::WriteAllText((Join-Path $Root 'window-action-error.json'),(ConvertTo-Json -InputObject @{error=$_.Exception.Message;line=$_.InvocationInfo.ScriptLineNumber} -Compress),[Text.UTF8Encoding]::new($false))
 exit 1
}
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$rows=@(Get-CimInstance Win32_Process)
$target=@($rows|Where-Object {$_.ProcessId -eq $TargetPid})
if($target.Count -ne 1 -or $target[0].SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId){throw 'Target not in current interactive session'}
$ids=[Collections.Generic.HashSet[int]]::new();[void]$ids.Add($TargetPid)
do{$n=$ids.Count;foreach($r in $rows){if($ids.Contains([int]$r.ParentProcessId)){[void]$ids.Add([int]$r.ProcessId)}}}while($ids.Count -ne $n)
$windows=@([Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children,[Windows.Automation.Condition]::TrueCondition)|Where-Object {$ids.Contains($_.Current.ProcessId)}|ForEach-Object {
 $w=$_
 @{name=$w.Current.Name;class=$w.Current.ClassName;pid=$w.Current.ProcessId;handle=$w.Current.NativeWindowHandle;controls=@($w.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition)|ForEach-Object {@{name=$_.Current.Name;type=$_.Current.ControlType.ProgrammaticName;id=$_.Current.AutomationId}})}
})
[IO.File]::WriteAllText((Join-Path $Root 'owned-windows.json'),(ConvertTo-Json -InputObject $windows -Depth 8),[Text.UTF8Encoding]::new($false))
if($DismissInstallerError){
 if($windows.Count -ne 1 -or $windows[0].class -ne '#32770' -or !(@($windows[0].controls|Where-Object {$_.name -like 'Failed to uninstall old application files*'}).Count)){throw 'Refuse to act on an unrecognized installer window'}
 $process=Get-Process -Id $TargetPid
 $heldHandle=$process.Handle
 Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class OwnedInstallerError {
 [DllImport("user32.dll",EntryPoint="SendMessageTimeoutW")] public static extern IntPtr Send(IntPtr h,uint m,UIntPtr w,IntPtr l,uint flags,uint timeout,out UIntPtr result);
}
'@
 $answer=[UIntPtr]::Zero
 if([OwnedInstallerError]::Send([IntPtr]$windows[0].handle,273,[UIntPtr]::new([uint64]2),[IntPtr]::Zero,2,5000,[ref]$answer) -eq [IntPtr]::Zero){throw 'Error dismissal outcome unknown'}
 if(!$process.WaitForExit(20000)){throw 'Owned installer did not exit'}
 [IO.File]::WriteAllText((Join-Path $Root 'installer-error-exit.json'),(ConvertTo-Json -InputObject @{pid=$TargetPid;exitCode=$process.ExitCode;creationTicks=$target[0].CreationDate.ToUniversalTime().Ticks;errorWindowVerified=$true;errorDismissed=$true} -Compress),[Text.UTF8Encoding]::new($false))
}
