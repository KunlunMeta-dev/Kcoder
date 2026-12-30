param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Owner)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
if([IO.File]::ReadAllText((Join-Path $Root 'owner.txt')) -cne $Owner){throw 'QA owner mismatch'}
$env:TEMP=Join-Path $Root 'tmp';$env:TMP=$env:TEMP
trap {
 [IO.File]::WriteAllText((Join-Path $Root 'fatal.json'),(@{error=$_.Exception.ToString();line=$_.InvocationInfo.ScriptLineNumber;node=$node;rootExists=(Test-Path -LiteralPath $Root)}|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false));exit 1
}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
public static class LoginRefreshWindowMonitor {
 sealed class ProbeForm:Form {protected override bool ShowWithoutActivation{get{return true;}}}
 delegate void Callback(IntPtr hook,uint ev,IntPtr hwnd,int obj,int child,uint thread,uint time);
 delegate bool WindowCallback(IntPtr hwnd,IntPtr data);
 [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min,uint max,IntPtr module,Callback callback,uint pid,uint thread,uint flags);
 [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
 [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
 [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback,IntPtr data);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd,StringBuilder text,int count);
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd,out uint pid);
 [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
 static readonly List<string> windows=new List<string>();
 static readonly HashSet<IntPtr> baseline=new HashSet<IntPtr>();
 static string Class(IntPtr hwnd){var b=new StringBuilder(256);GetClassName(hwnd,b,b.Capacity);return b.ToString();}
 static bool Terminal(string c){return c=="ConsoleWindowClass" || c=="CASCADIA_HOSTING_WINDOW_CLASS" || c=="PseudoConsoleWindow";}
 public static int ExitCode,Events,PositiveControlEvents;
 public static string Output,Error,VisibleTerminalEvents;
 public static long ChildPid,ChildCreatedTicks;
 public static bool ForegroundUnchanged;
 public static void Run(string executable,string root) {
  windows.Clear();baseline.Clear();Events=0;PositiveControlEvents=0;
  EnumWindows((h,d)=>{baseline.Add(h);return true;},IntPtr.Zero);
  IntPtr foreground=GetForegroundWindow();
  var probe=new ProbeForm();probe.ShowInTaskbar=false;probe.FormBorderStyle=FormBorderStyle.None;
  probe.StartPosition=FormStartPosition.Manual;probe.Location=new System.Drawing.Point(-30000,-30000);probe.Size=new System.Drawing.Size(1,1);
  IntPtr probeHandle=probe.Handle;
  Callback callback=(hook,ev,hwnd,obj,child,thread,time)=>{
   if(obj!=0 || child!=0 || hwnd==IntPtr.Zero)return;
   Events++;
   if(hwnd==probeHandle){PositiveControlEvents++;return;}
   string c=Class(hwnd);
   if(Terminal(c) && IsWindowVisible(hwnd) && !baseline.Contains(hwnd)){
    uint pid;GetWindowThreadProcessId(hwnd,out pid);windows.Add(c+":"+pid);
   }
  };
  IntPtr handle=SetWinEventHook(0x8002,0x8002,IntPtr.Zero,callback,0,0,0);
  if(handle==IntPtr.Zero)throw new InvalidOperationException("WinEvent monitor unavailable");
  try{
   probe.Show();for(int i=0;i<10;i++){Application.DoEvents();Thread.Sleep(5);}probe.Hide();
   if(PositiveControlEvents==0)throw new InvalidOperationException("WinEvent positive control not observed");
   using(var p=new Process()){
    p.StartInfo.FileName=executable;
    p.StartInfo.Arguments="--test test/studio-login-link.test.js src/windows-current-identity.test.mjs";
    p.StartInfo.WorkingDirectory=root;p.StartInfo.UseShellExecute=false;p.StartInfo.CreateNoWindow=true;
    p.StartInfo.RedirectStandardOutput=true;p.StartInfo.RedirectStandardError=true;
    p.Start();ChildPid=p.Id;ChildCreatedTicks=p.StartTime.ToUniversalTime().Ticks;
    System.IO.File.WriteAllText(System.IO.Path.Combine(root,"node.pid"),ChildPid.ToString());
    System.IO.File.WriteAllText(System.IO.Path.Combine(root,"node.created"),ChildCreatedTicks.ToString());
    var output=p.StandardOutput.ReadToEndAsync();var error=p.StandardError.ReadToEndAsync();
    var deadline=DateTime.UtcNow.AddSeconds(90);
    while(!p.HasExited){Application.DoEvents();if(DateTime.UtcNow>deadline){p.Kill();throw new TimeoutException("Owned Node test deadline exceeded");}Thread.Sleep(5);}
    p.WaitForExit();Output=output.GetAwaiter().GetResult();Error=error.GetAwaiter().GetResult();ExitCode=p.ExitCode;
   }
   for(int i=0;i<20;i++){Application.DoEvents();Thread.Sleep(5);}
   ForegroundUnchanged=foreground==GetForegroundWindow();VisibleTerminalEvents=string.Join(",",windows.ToArray());
  }finally{UnhookWinEvent(handle);probe.Dispose();GC.KeepAlive(callback);}
 }
}
'@ -ReferencedAssemblies System,System.Core,System.Windows.Forms,System.Drawing
$node=(Get-Command node.exe -CommandType Application|Select-Object -First 1).Source
if(!(Test-Path -LiteralPath $node -PathType Leaf)){throw 'Source-test Node executable is unavailable'}
[LoginRefreshWindowMonitor]::Run($node,$Root)
$utf8=[Text.UTF8Encoding]::new($false)
[IO.File]::WriteAllText((Join-Path $Root 'stdout.log'),[LoginRefreshWindowMonitor]::Output,$utf8)
[IO.File]::WriteAllText((Join-Path $Root 'stderr.log'),[LoginRefreshWindowMonitor]::Error,$utf8)
$receipt=@{sourceOnly=$true;installedPackageUnchanged=$true;session=[Diagnostics.Process]::GetCurrentProcess().SessionId;exitCode=[LoginRefreshWindowMonitor]::ExitCode;node=$node;nodePid=[LoginRefreshWindowMonitor]::ChildPid;nodeCreatedTicks=[LoginRefreshWindowMonitor]::ChildCreatedTicks;windowHookPositiveControl=[LoginRefreshWindowMonitor]::PositiveControlEvents;windowShowEvents=[LoginRefreshWindowMonitor]::Events;newVisibleTerminalEvents=[LoginRefreshWindowMonitor]::VisibleTerminalEvents;foregroundUnchanged=[LoginRefreshWindowMonitor]::ForegroundUnchanged;personalHomeUsed=$false;modelRequests=0}
[IO.File]::WriteAllText((Join-Path $Root 'receipt.json'),($receipt|ConvertTo-Json -Compress),$utf8)
