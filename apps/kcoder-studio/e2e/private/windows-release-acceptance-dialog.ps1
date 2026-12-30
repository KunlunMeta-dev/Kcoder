param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Owner,[Parameter(Mandatory=$true)][ValidateSet('save','cancel')][string]$Action,[Parameter(Mandatory=$true)][string]$Attempt)
$ErrorActionPreference='Stop'
$utf8=[Text.UTF8Encoding]::new($false)
if((Get-Content -Raw -LiteralPath (Join-Path $Root 'owner.txt')) -ne $Owner){throw 'QA owner mismatch'}
if($Attempt -notmatch '^[a-f0-9-]{36}$'){throw 'Invalid dialog attempt'}
$result=Join-Path $Root ('dialog-'+$Attempt+'.json')
if(Test-Path $result){throw 'Dialog attempt must never be replayed'}
function Publish($value){$tmp=$result+'.tmp';[IO.File]::WriteAllText($tmp,($value|ConvertTo-Json -Depth 6 -Compress),$utf8);if(Test-Path $result){[IO.File]::Replace($tmp,$result,[Management.Automation.Language.NullString]::Value)}else{[IO.File]::Move($tmp,$result)}}
try {
 $target=[int](Get-Content -LiteralPath (Join-Path $Root 'host.pid'))
 $process=Get-CimInstance Win32_Process -Filter "ProcessId=$target"
 if($process.CreationDate.ToUniversalTime().Ticks -ne [long](Get-Content (Join-Path $Root 'host.created'))){throw 'Owned app PID changed'}
 if($process.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId){throw 'Owned app is in another interactive session'}
 Add-Type -AssemblyName UIAutomationClient
 Add-Type -AssemblyName UIAutomationTypes
 $rows=@(Get-CimInstance Win32_Process)
 $owned=[Collections.Generic.HashSet[int]]::new();[void]$owned.Add($target)
 do {$before=$owned.Count;foreach($row in $rows){if($owned.Contains([int]$row.ParentProcessId)){[void]$owned.Add([int]$row.ProcessId)}}} while($owned.Count -ne $before)
 $visible=@([Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children,[Windows.Automation.Condition]::TrueCondition)|Where-Object {$owned.Contains($_.Current.ProcessId)}|ForEach-Object {[pscustomobject]@{Pid=$_.Current.ProcessId;Class=$_.Current.ClassName;Name=$_.Current.Name;Handle=$_.Current.NativeWindowHandle}})
 Publish @{status='searching';action=$Action;ownedWindows=$visible;ownedPids=@($owned)}
 $pidCondition=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty,$target)
 $classCondition=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ClassNameProperty,'#32770')
 $conditions=@($owned|ForEach-Object {[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty,[int]$_)})
 $anyOwner=[Windows.Automation.OrCondition]::new([Windows.Automation.Condition[]]$conditions)
 $condition=[Windows.Automation.AndCondition]::new($anyOwner,$classCondition)
 $dialog=$null
 $deadline=[DateTime]::UtcNow.AddSeconds(15)
 do {$dialog=[Windows.Automation.AutomationElement]::RootElement.FindFirst([Windows.Automation.TreeScope]::Descendants,$condition);if(!$dialog){Start-Sleep -Milliseconds 100}} while(!$dialog -and [DateTime]::UtcNow -lt $deadline)
 if(!$dialog){throw 'Owned native save dialog not found'}
 $controls=@($dialog.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition)|ForEach-Object {[pscustomobject]@{Id=$_.Current.AutomationId;Type=$_.Current.ControlType.ProgrammaticName}})
 Publish @{status='observed';action=$Action;controls=$controls}
 $env:TEMP=Join-Path $Root 'tmp';$env:TMP=$env:TEMP
 Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class QaSaveDialog {
 [DllImport("user32.dll",EntryPoint="SendMessageTimeoutW")] static extern IntPtr Command(IntPtr h,uint msg,UIntPtr w,IntPtr l,uint flags,uint timeout,out UIntPtr result);
 public static void Act(IntPtr dialog,int action) {
   UIntPtr result;if(Command(dialog,273,(UIntPtr)action,IntPtr.Zero,2,5000,out result)==IntPtr.Zero)throw new InvalidOperationException("Native dialog action outcome unknown");
 }
}
'@
 $handle=[IntPtr]$dialog.Current.NativeWindowHandle
 if($handle -eq [IntPtr]::Zero){throw 'Owned native dialog has no window handle'}
 Publish @{status='action_started';action=$Action;controls=$controls}
 [QaSaveDialog]::Act($handle,$(if($Action -eq 'save'){1}else{2}))
 Publish @{status='action_completed';action=$Action;controls=$controls}
} catch {Publish @{status='failed_or_unknown';action=$Action;error=$_.Exception.Message;controls=$controls;ownedWindows=$visible;ownedPids=@($owned)};exit 1}
