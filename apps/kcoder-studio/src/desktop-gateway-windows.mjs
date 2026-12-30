import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { win32 } from 'node:path';
import { Duplex } from 'node:stream';
import { hostDirectory, unavailable } from './desktop-gateway-transport.mjs';
import { loadStorageNative } from './storage-lease.mjs';

// This helper owns a single local named-pipe instance. The only parameters in
// the command are the role, public profile fingerprint and owning process ID.
// Messages, including the bounded desktop session, use inherited pipes only.
const helper = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$pipe=$null
try {
  $step='parent'
  $hostProcess=[Diagnostics.Process]::GetProcessById(__PARENT__)
  $null=$hostProcess.Handle
  if ($hostProcess.HasExited -or $hostProcess.StartTime -gt (Get-Process -Id $PID).StartTime) {throw 'parent'}
  $server=__SERVER__
  $step='identity'
  $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
  if ($null -eq $sid) {throw 'identity'}
  $name='KCoder-Desktop-'+$sid.Value+'-__PROFILE__'
  $dir=[IO.Pipes.PipeDirection]::InOut
  $async=[IO.Pipes.PipeOptions]::Asynchronous
  $full=[IO.Pipes.PipeAccessRights]::FullControl
  if ($server) {
    $step='descriptor'
    $acl=[IO.Pipes.PipeSecurity]::new()
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true,$false)
    $acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($sid,$full,[Security.AccessControl.AccessControlType]::Allow))
    $step='server'
    Add-Type -TypeDefinition @'
using System;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class DesktopControlPipe {
  [StructLayout(LayoutKind.Sequential)]
  struct Security { public int Length; public IntPtr Descriptor; public int Inherit; }
  [DllImport("kernel32.dll",EntryPoint="CreateNamedPipeW",CharSet=CharSet.Unicode,SetLastError=true)]
  static extern SafePipeHandle Create(string name,uint openMode,uint mode,uint instances,uint output,uint input,uint timeout,ref Security attrs);
  const uint PIPE_REJECT_REMOTE_CLIENTS=8,FILE_FLAG_FIRST_PIPE_INSTANCE=0x80000;
  public static NamedPipeServerStream Open(string name,byte[] descriptor) {
    var bytes=GCHandle.Alloc(descriptor,GCHandleType.Pinned);
    try {
      var attrs=new Security { Length=Marshal.SizeOf(typeof(Security)), Descriptor=bytes.AddrOfPinnedObject() };
      var handle=Create(@"\\.\pipe\"+name,0x40000003|FILE_FLAG_FIRST_PIPE_INSTANCE,PIPE_REJECT_REMOTE_CLIENTS,1,16384,16384,0,ref attrs);
      if (handle.IsInvalid) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      try { return new NamedPipeServerStream(PipeDirection.InOut,true,false,handle); }
      catch { handle.Dispose(); throw; }
    } finally { bytes.Free(); }
  }
}
'@
    $pipe=[DesktopControlPipe]::Open($name,$acl.GetSecurityDescriptorBinaryForm())
    [Console]::Error.WriteLine('LISTENING')
    $accept=$pipe.BeginWaitForConnection($null,$null)
    while (!$accept.AsyncWaitHandle.WaitOne(500)) {if ($hostProcess.HasExited) {exit 1}}
    $pipe.EndWaitForConnection($accept)
  } else {
    $step='client'
    $rights=[IO.Pipes.PipeAccessRights]::ReadWrite -bor [IO.Pipes.PipeAccessRights]::ReadPermissions
    $pipe=[IO.Pipes.NamedPipeClientStream]::new('.',$name,$rights,$async,[Security.Principal.TokenImpersonationLevel]::Identification,[IO.HandleInheritability]::None)
    $step='connect'
    $pipe.Connect(4500)
  }
  $step='security'
  $security=$pipe.GetAccessControl()
  if (!$security.GetOwner([Security.Principal.SecurityIdentifier]).Equals($sid)) {throw 'owner'}
  $step='rules'
  $allowed=$false
  foreach ($rule in $security.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
    if ($rule.IsInherited) {throw 'inherited'}
    if ($rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow) {
      if (!$rule.IdentityReference.Equals($sid)) {throw 'scope'}
      $step='rules'
  $allowed=$true
    } else {throw 'unexpected access rule'}
  }
  if (!$allowed) {throw 'access'}
  [Console]::Error.WriteLine('CONNECTED')
  $step='pump'
  $source=[Console]::OpenStandardInput()
  $sink=[Console]::OpenStandardOutput()
  $send=$source.CopyToAsync($pipe)
  $receive=$pipe.CopyToAsync($sink)
  while (!$hostProcess.HasExited) {
    $done=[Threading.Tasks.Task]::WaitAny([Threading.Tasks.Task[]]@($send,$receive),500)
    if ($done -eq 0) {$send.GetAwaiter().GetResult();$pipe.Flush();break}
    if ($done -eq 1) {$receive.GetAwaiter().GetResult();$sink.Flush();break}
  }
} catch {
  [Console]::Error.WriteLine('FAILED-'+$step+'-'+$_.Exception.GetBaseException().GetType().Name)
  exit 1
} finally {
  if ($null -ne $pipe) {$pipe.Dispose()}
  if ($null -ne $hostProcess) {$hostProcess.Dispose()}
}
`;

export function windowsPipeCommand(profile, server, systemRoot = process.env.SystemRoot) {
  if (!/^[a-f0-9]{64}$/.test(profile) || typeof server !== 'boolean' ||
      !/^[a-z]:[\\/]/i.test(systemRoot) || /[\0\r\n]/.test(systemRoot)) throw unavailable();
  const system32 = win32.join(systemRoot, 'System32');
  const directory = win32.join(system32, 'WindowsPowerShell', 'v1.0');
  const source = helper.replace('__PARENT__', String(process.pid)).replace('__SERVER__', server ? '$true' : '$false')
    .replace('__PROFILE__', profile);
  return {
    program: win32.join(directory, 'powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')],
    options: { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: {
      SystemRoot: systemRoot, WINDIR: systemRoot, SystemDrive: systemRoot.slice(0, 2),
      ...(process.env.TEMP ? { TEMP: process.env.TEMP, TMP: process.env.TEMP } : {}),
      PATH: system32, PSModulePath: win32.join(directory, 'Modules'),
    } },
  };
}

function pipeBridge(profile, server, connected) {
  const { program, args, options } = windowsPipeCommand(profile, server);
  const child = spawn(program, args, options);
  const closed = once(child, 'close').catch(() => {});
  let stream;
  const kill = () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
  };
  const ready = new Promise((resolve, reject) => {
    let buffer = '';
    const failed = () => { kill(); reject(unavailable()); };
    const timer = setTimeout(failed, 10_000);
    child.once('error', failed);
    child.stdin.on('error', () => stream?.destroy());
    child.stdout.on('error', () => stream?.destroy());
    child.once('close', () => { clearTimeout(timer); reject(unavailable()); stream?.destroy(); });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 256) return failed();
      while (buffer.includes('\n')) {
        const line = buffer.slice(0, buffer.indexOf('\n')).trim();
        buffer = buffer.slice(buffer.indexOf('\n') + 1);
        if (/^FAILED-[a-z]{1,20}-[A-Za-z]{1,80}$/.test(line)) {
          reject(new Error('DESKTOP_GATEWAY_PIPE_' + line));
          return;
        }
        if (line === 'LISTENING' && server) { clearTimeout(timer); resolve(); continue; }
        if (line !== 'CONNECTED' || stream) return failed();
        clearTimeout(timer);
        stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
        stream.on('error', kill);
        let deadline;
        stream.setTimeout = (ms, callback) => {
          clearTimeout(deadline);
          if (ms) deadline = setTimeout(() => callback ? callback() : stream.destroy(), ms);
        };
        stream.once('close', () => { clearTimeout(deadline); kill(); });
        connected?.(stream);
        resolve(stream);
      }
    });
  });
  return { ready, closed, kill, connected: () => !!stream };
}

async function windowsOwnerActive(root) {
  const native = await loadStorageNative();
  const active = native.trySharedExisting(hostDirectory(root), 'kcoder-storage.lock');
  if (active === null) return true;
  if (active !== undefined) native.close(active);
  return false;
}

export async function waitForWindowsOwnerExit(root) {
  const deadline = performance.now() + 5000;
  while (await windowsOwnerActive(root)) {
    if (performance.now() >= deadline) throw unavailable();
    await delay(50);
  }
}

export async function connectWindowsHost(root, scope) {
  if (!await windowsOwnerActive(root)) return;
  // An inaccessible control pipe never authorizes a second host.
  return connectWindowsPipe(scope.split('.')[0]);
}

export const connectWindowsPipe = profile => pipeBridge(profile, false).ready;

export async function listenWindowsHost(profile, connected, failed) {
  let bridge, listening = true;
  const launch = async () => {
    bridge = pipeBridge(profile, true, connected);
    await bridge.ready;
    void bridge.closed.then(async () => {
      if (!listening) return;
      if (!bridge.connected()) return failed();
      try { await launch(); } catch { failed(); }
    });
  };
  await launch();
  return {
    get listening() { return listening; },
    close() {
      listening = false;
      if (!bridge.connected()) bridge.kill();
    },
    async drained() {
      const timer = setTimeout(bridge.kill, 1500);
      try { await bridge.closed; } finally { clearTimeout(timer); }
    },
  };
}
