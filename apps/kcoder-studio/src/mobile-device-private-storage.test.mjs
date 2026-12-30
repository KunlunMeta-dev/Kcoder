import { once } from 'node:events';
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rename, link, symlink, rm, lstat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { windowsPrivateDeviceStorage, windowsPrivateStorageCommandLineLength } from './mobile-device-private-storage.js';

async function fixture(t, prefix = 'kcoder-private-device-') {
  const parent = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const directory = join(parent, 'private');
  await mkdir(directory);
  return { parent, directory };
}

const windows = { skip: process.platform !== 'win32' && 'Windows file identity requires Windows', timeout: 30_000 };
const unavailable = reason => error => error.code === 'MOBILE_DEVICE_STORAGE_UNAVAILABLE' && error.reason === reason;
function storeLockPort(identity) {
  return 49_152 + (createHash('sha256').update(identity, 'utf8').digest().readUInt32BE(0) % 16_384);
}

async function listenForStore(identity, t) {
  const server = createServer(socket => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      const listening = () => { server.off('error', failed); resolve(); };
      const failed = error => { server.off('listening', listening); reject(error); };
      server.once('error', failed);
      server.once('listening', listening);
      server.listen({ host: '127.0.0.1', port: storeLockPort(identity), exclusive: true });
    });
  } catch (error) {
    try { server.close(); } catch {}
    if (['EADDRINUSE', 'EACCES'].includes(error.code)) {
      t.skip('The fixture-derived loopback lease port is already occupied');
      return null;
    }
    throw error;
  }
  const close = () => server.listening ? new Promise(resolve => server.close(() => resolve())) : Promise.resolve();
  t.after(close);
  return { server, close };
}

async function renameChildRepeatedly(file, temporary, settled) {
  let count = 0;
  const deadline = Date.now() + 900;
  while (Date.now() < deadline && !settled()) {
    await rename(file, temporary);
    try { await rename(temporary, file); }
    catch (error) { await rename(temporary, file).catch(() => {}); throw error; }
    count++;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  return count;
}

test('Windows guard bootstrap stays below the CreateProcess command-line budget', () => {
  assert.ok(windowsPrivateStorageCommandLineLength() < 30_000);
});

test('Windows accepts ordinary Node-created files and preserves identity and bytes', windows, async t => {
  const { directory } = await fixture(t);
  const identity = await windowsPrivateDeviceStorage(directory, true);
  const key = 'a'.repeat(64);
  await writeFile(join(directory, '.key'), key);
  assert.equal(await windowsPrivateDeviceStorage(directory, false), identity);
  await writeFile(join(directory, 'devices.json.tmp'), '{"version":1}');
  await rename(join(directory, 'devices.json.tmp'), join(directory, 'devices.json'));
  assert.equal(await windowsPrivateDeviceStorage(directory, false), identity);
  assert.equal(await readFile(join(directory, '.key'), 'utf8'), key);
  assert.equal(await readFile(join(directory, 'devices.json'), 'utf8'), '{"version":1}');
});

test('Windows private storage supports Unicode paths through UTF-8 stdin', windows, async t => {
  const { directory } = await fixture(t, 'kcoder-私有-');
  const identity = await windowsPrivateDeviceStorage(directory, true);
  await writeFile(join(directory, '.key'), 'b'.repeat(64));
  assert.equal(await windowsPrivateDeviceStorage(directory, false), identity);
});

test('Windows storage validation waits for the Node lease before opening child handles', windows, async t => {
  const { directory } = await fixture(t);
  const identity = await windowsPrivateDeviceStorage(directory, true);
  const keyPath = join(directory, '.key');
  const key = 'lease-fixture-preserved-key';
  await writeFile(keyPath, key);
  const lease = await listenForStore(identity, t);
  if (!lease) return;
  let settled = false;
  const repair = windowsPrivateDeviceStorage(directory, false).then(
    value => ({ value }), error => ({ error }),
  ).finally(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(settled, false, 'guard must wait while the Node store lease is held');
  const temporary = join(directory, `devices.json.${randomUUID()}.tmp`);
  assert.ok(await renameChildRepeatedly(keyPath, temporary, () => settled), 'held store lease must not let the guard retain a child no-delete handle');
  await lease.close();
  const result = await repair;
  assert.equal(result.value, identity);
  assert.equal(await readFile(keyPath, 'utf8'), key);
});

test('Windows native exclusive bind blocks a Node listener on the same store lease', windows, async t => {
  const { directory } = await fixture(t, 'kcoder-private-native-lease-');
  const identity = await windowsPrivateDeviceStorage(directory, true);
  const port = storeLockPort(identity);
  const source = `$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System.Net;
using System.Net.Sockets;
public static class KcoderStoreLeaseFixture {
  public static Socket Bind(int port) {
    var socket = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);
    socket.ExclusiveAddressUse = true;
    try { socket.Bind(new IPEndPoint(IPAddress.Loopback, port)); return socket; }
    catch { socket.Dispose(); throw; }
  }
}
'@
try { $lease = [KcoderStoreLeaseFixture]::Bind(${port}) }
catch [System.Net.Sockets.SocketException] {
  [Console]::Out.WriteLine('LEASE_BUSY ' + [int]$_.Exception.SocketErrorCode)
  [Console]::Out.Flush()
  exit 0
}
[Console]::Out.WriteLine('LEASE_READY')
[Console]::Out.Flush()
[void][Console]::In.ReadLine()
$lease.Dispose()`;
  const encoded = Buffer.from(source, 'utf16le').toString('base64');
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let stdout = '', stderr = '';
  let resolveMarker;
  const marker = new Promise(resolve => { resolveMarker = resolve; });
  child.stdout.on('data', chunk => {
    stdout = (stdout + chunk.toString('utf8')).slice(-4096);
    const line = stdout.split(/\r?\n/).find(value => value === 'LEASE_READY' || value.startsWith('LEASE_BUSY '));
    if (line) resolveMarker(line);
  });
  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-4096); });
  child.once('error', error => resolveMarker({ error }));
  child.once('exit', (code, signal) => resolveMarker({ code, signal }));
  const closeLease = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdin.write('\n');
    let timeout;
    const closed = await Promise.race([
      exited.then(() => true),
      new Promise(resolve => { timeout = setTimeout(() => resolve(false), 1500); }),
    ]);
    clearTimeout(timeout);
    if (!closed) {
      child.kill('SIGKILL');
      await exited;
    }
  };
  t.after(closeLease);

  let ready;
  let markerTimeout;
  try {
    ready = await Promise.race([
      marker,
      new Promise((_, reject) => { markerTimeout = setTimeout(() => reject(new Error(`Native lease bind timed out: ${stderr}`)), 10_000); }),
    ]);
  } catch (error) {
    await closeLease();
    throw error;
  } finally {
    clearTimeout(markerTimeout);
  }
  if (typeof ready === 'string' && ready.startsWith('LEASE_BUSY ')) {
    await closeLease();
    t.skip(`Fixture-derived loopback lease port is occupied (Winsock ${ready.slice('LEASE_BUSY '.length)})`);
    return;
  }
  assert.equal(ready, 'LEASE_READY', `native lease bind failed: ${JSON.stringify(ready)}; ${stderr}`);

  const blocked = createServer();
  const bindResult = await new Promise(resolve => {
    const listening = () => { blocked.off('error', failed); resolve({ listening: true }); };
    const failed = error => { blocked.off('listening', listening); resolve({ error }); };
    blocked.once('listening', listening);
    blocked.once('error', failed);
    blocked.listen({ host: '127.0.0.1', port, exclusive: true });
  });
  if (bindResult.listening) await new Promise(resolve => blocked.close(resolve));
  assert.equal(bindResult.error?.code, 'EADDRINUSE', 'Node must not acquire a port held by the native exclusive bind');

  await closeLease();
  assert.equal(child.exitCode, 0, `native lease fixture did not exit cleanly: ${stderr}`);
  const available = createServer();
  await new Promise((resolve, reject) => {
    available.once('listening', resolve);
    available.once('error', reject);
    available.listen({ host: '127.0.0.1', port, exclusive: true });
  });
  await new Promise(resolve => available.close(resolve));
});

test('Windows busy store lease times out without modifying files and allows an explicit retry', windows, async t => {
  const { directory } = await fixture(t);
  const identity = await windowsPrivateDeviceStorage(directory, true);
  const keyPath = join(directory, '.key');
  const key = 'lease-fixture-preserved-key';
  await writeFile(keyPath, key);
  const lease = await listenForStore(identity, t);
  if (!lease) return;
  let settled = false;
  const outcome = windowsPrivateDeviceStorage(directory, false).then(
    value => ({ value }), error => ({ error }),
  ).finally(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(settled, false, 'guard must wait while the Node store lease is held');
  const temporary = join(directory, `devices.json.${randomUUID()}.tmp`);
  assert.ok(await renameChildRepeatedly(keyPath, temporary, () => settled), 'guard must not hold child handles while waiting for the lease');
  const result = await outcome;
  assert.equal(result.error?.code, 'MOBILE_DEVICE_STORAGE_UNAVAILABLE');
  assert.equal(result.error?.reason, 'store_busy');
  assert.equal(lease.server.listening, true, 'failed lock acquisition must leave the Node lease untouched');
  assert.equal(await readFile(keyPath, 'utf8'), key);
  await lease.close();
  assert.equal(await windowsPrivateDeviceStorage(directory, false), identity);
  assert.equal(await readFile(keyPath, 'utf8'), key);
});

test('Windows rejects a hard-linked child without changing the external file', windows, async t => {
  const { parent, directory } = await fixture(t);
  await windowsPrivateDeviceStorage(directory, true);
  const external = join(parent, 'external');
  await writeFile(external, 'unchanged');
  await link(external, join(directory, '.key'));
  await assert.rejects(windowsPrivateDeviceStorage(directory, false), unavailable('unsafe_file'));
  assert.equal(await readFile(external, 'utf8'), 'unchanged');
});

test('Windows rejects unknown direct children without touching their contents', windows, async t => {
  const { parent, directory } = await fixture(t);
  const unknown = join(directory, 'unexpected');
  await writeFile(unknown, 'preserve unknown child');
  await assert.rejects(windowsPrivateDeviceStorage(directory, false), unavailable('unsafe_file'));
  assert.equal(await readFile(unknown, 'utf8'), 'preserve unknown child');
});

for (const kind of ['empty', 'nonempty', 'directory', 'hard link']) {
  test(`Windows checks the inert recovery marker without modifying the ledger (${kind})`, windows, async t => {
    const { parent, directory } = await fixture(t);
    const marker = join(directory, 'kcoder-gateway-ledger.lock');
    const key = join(directory, '.key');
    const ledger = join(directory, 'devices.json');
    const keyBytes = Buffer.from('c'.repeat(64));
    const ledgerBytes = Buffer.from('{"version":1,"devices":[]}\n');
    await writeFile(key, keyBytes);
    await writeFile(ledger, ledgerBytes);
    const identity = await windowsPrivateDeviceStorage(directory);
    if (kind === 'directory') await mkdir(marker);
    else if (kind === 'hard link') {
      const original = join(parent, 'empty-original');
      await writeFile(original, '');
      await link(original, marker);
    } else await writeFile(marker, kind === 'nonempty' ? 'preserve unexpected bytes' : '');
    const before = await lstat(marker);

    if (kind === 'empty') assert.equal(await windowsPrivateDeviceStorage(directory), identity);
    else await assert.rejects(windowsPrivateDeviceStorage(directory), unavailable('unsafe_file'));

    const after = await lstat(marker);
    assert.equal(after.ino, before.ino);
    assert.equal(after.size, before.size);
    assert.equal(after.nlink, before.nlink);
    assert.equal(after.mtimeMs, before.mtimeMs);
    if (kind === 'nonempty') assert.equal(await readFile(marker, 'utf8'), 'preserve unexpected bytes');
    assert.deepEqual(await readFile(key), keyBytes);
    assert.deepEqual(await readFile(ledger), ledgerBytes);
  });
}

test('Windows rejects a reparse-point device JSON temp', windows, async t => {
  const { parent, directory } = await fixture(t);
  const target = join(parent, 'temp-target');
  const temporary = join(directory, `devices.json.${randomUUID()}.tmp`);
  await writeFile(target, 'preserve symlink target');
  try { await symlink(target, temporary, 'file'); }
  catch { t.skip('Creating a Windows file symlink requires Developer Mode or an elevated token'); return; }
  await assert.rejects(windowsPrivateDeviceStorage(directory, false), unavailable('reparse_point'));
  assert.equal(await readFile(target, 'utf8'), 'preserve symlink target');
});

test('Windows rejects a hard-linked device JSON temp', windows, async t => {
  const { parent, directory } = await fixture(t);
  const target = join(parent, 'temp-target');
  const temporary = join(directory, `devices.json.${randomUUID()}.tmp`);
  await writeFile(target, 'preserve hard-linked target');
  await link(target, temporary);
  await assert.rejects(windowsPrivateDeviceStorage(directory, false), unavailable('unsafe_file'));
  assert.equal(await readFile(target, 'utf8'), 'preserve hard-linked target');
});

test('Windows rejects a directory at a reserved child path', windows, async t => {
  const { parent, directory } = await fixture(t);
  await mkdir(join(directory, '.key'));
  await assert.rejects(windowsPrivateDeviceStorage(directory, false), unavailable('unsafe_file'));
});

test('Windows refuses to initialize a nonempty root', windows, async t => {
  const { directory } = await fixture(t);
  await writeFile(join(directory, 'unexpected'), 'preserve');
  await assert.rejects(windowsPrivateDeviceStorage(directory, true), unavailable('unsafe_file'));
  assert.equal(await readFile(join(directory, 'unexpected'), 'utf8'), 'preserve');
});

test('Windows rejects a junction before initialization', windows, async t => {
  const { parent, directory } = await fixture(t);
  const target = join(parent, 'external-directory');
  await mkdir(target);
  await rm(directory, { recursive: true });
  await symlink(target, directory, 'junction');
  await assert.rejects(windowsPrivateDeviceStorage(directory, true), unavailable('reparse_point'));
});

for (const prewarm of [false, true]) for (const mode of ['normal-exit', 'parent-crash']) {
  test(`Windows ${prewarm ? 'prewarmed' : 'on-demand'} guard follows its exact Node parent on ${mode}`, windows, async t => {
    const { directory } = await fixture(t);
    const query = owner => `$ProgressPreference='SilentlyContinue';$expected=Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe';$items=@(Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${owner}'|Where-Object{$_.ProcessId -ne $PID}|Select-Object ProcessId,ParentProcessId,CreationDate,ExecutablePath);$owned=@($items|Where-Object{$_.ExecutablePath -ieq $expected});[pscustomobject]@{candidateCount=$items.Count;expectedExecutablePath=$expected;candidates=$items;matches=$owned}|ConvertTo-Json -Compress -Depth 4`;
    const encoded = source => Buffer.from(source, 'utf16le').toString('base64');
    const source = `import {windowsPrivateDeviceStorage,prepareWindowsStorageGuard} from ${JSON.stringify(new URL('./mobile-device-private-storage.js', import.meta.url).href)};
      import {execFileSync} from 'node:child_process';
      if (${prewarm}) prepareWindowsStorageGuard();
      await windowsPrivateDeviceStorage(${JSON.stringify(directory)},true);
      const script=${JSON.stringify(query('__OWNER__'))}.replace('__OWNER__',String(process.pid));
      const observation=JSON.parse(execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{encoding:'utf8',windowsHide:true}));
      console.log('GUARD_QUERY '+JSON.stringify(observation));
      const rows=Array.isArray(observation.matches)?observation.matches:observation.matches&&typeof observation.matches==='object'?[observation.matches]:[];
      if(rows.length!==1)throw new Error('Expected exactly one exact-path owned guard child');
      console.log('GUARD_OWNER '+JSON.stringify(rows[0]));
      ${mode === 'parent-crash' ? 'setInterval(()=>{},1000);' : ''}`;
    const child = spawn(process.execPath, ['--input-type=module','-e',source], {windowsHide:true,stdio:['ignore','pipe','pipe']});
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    let output = '', stderr = '';
    child.stdout.on('data', chunk => { output = (output + chunk).slice(-4096); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
    const exited = once(child,'exit');
    const deadline = Date.now() + 15_000;
    while (!output.includes('GUARD_OWNER ') && child.exitCode === null && Date.now() < deadline) await new Promise(done=>setTimeout(done,25));
    const queryLine = output.split('\n').find(value=>value.startsWith('GUARD_QUERY '));
    if (queryLine) {
      const observation = JSON.parse(queryLine.slice('GUARD_QUERY '.length));
      t.diagnostic(JSON.stringify({candidateCount:observation.candidateCount,
        matchesShape:Array.isArray(observation.matches)?'array':observation.matches===null?'null':typeof observation.matches,
        expectedExecutablePath:observation.expectedExecutablePath,candidates:observation.candidates}));
    }
    const line = output.split('\n').find(value=>value.startsWith('GUARD_OWNER '));
    assert.ok(line, `owned guard startup failed: ${stderr}`);
    const guard = JSON.parse(line.slice('GUARD_OWNER '.length));
    assert.ok(Number.isSafeInteger(guard.ProcessId) && guard.ProcessId > 0);
    if (mode === 'parent-crash') child.kill('SIGKILL');
    const [code] = await Promise.race([exited,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error('Owned Node parent did not exit')),5000);timer.unref();})]);
    if (mode === 'normal-exit') assert.equal(code,0,'idle guard must not pin a normal Gateway exit');
    let gone = false;
    for (let attempt=0; attempt<10 && !gone; attempt++) {
      const script = `$item=Get-CimInstance Win32_Process -Filter 'ProcessId = ${guard.ProcessId}';if($item){$item|Select-Object CreationDate|ConvertTo-Json -Compress}else{'null'}`;
      const observed = JSON.parse(execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',encoded(script)],{encoding:'utf8',windowsHide:true}));
      gone = observed === null || observed.CreationDate !== guard.CreationDate;
      if (!gone) await new Promise(done=>setTimeout(done,100));
    }
    assert.ok(gone,'the held exact-parent guard must exit without PID/name cleanup');
  });
}

test('the Windows guard narrows a shared pairing folder and keeps the existing files', windows, async t => {
  const { directory } = await fixture(t)
  const ledger = join(directory, 'devices.json')
  await writeFile(ledger, 'existing fixture')
  const script = statement => execFileSync(
    join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference = 'Stop'; " + statement],
    { env: { ...process.env, KCODER_TEST_STORE: directory }, windowsHide: true }
  )
  script(`
    $folder = $env:KCODER_TEST_STORE
    $acl = Get-Acl -LiteralPath $folder
    $users = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($users,'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'))
    Set-Acl -LiteralPath $folder -AclObject $acl
  `)
  const before = await windowsPrivateDeviceStorage(directory, false)
  assert.equal(await windowsPrivateDeviceStorage(directory, false), before)
  assert.equal(await readFile(ledger, 'utf8'), 'existing fixture')
  script(`
    foreach($path in @($env:KCODER_TEST_STORE, (Join-Path $env:KCODER_TEST_STORE 'devices.json'))) {
      $acl = Get-Acl -LiteralPath $path
      foreach($entry in $acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])) {
        if ($entry.IdentityReference.Value -eq 'S-1-5-32-545' -and $entry.AccessControlType -eq 'Allow') {
          throw 'A shared read grant remained'
        }
      }
    }
  `)
})
