import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, symlink, lstat, rename, realpath } from 'node:fs/promises';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connectWindowsPipe, listenWindowsHost, windowsPipeCommand } from '../src/desktop-gateway-windows.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { desktopOwner, reconnectDesktopGateway } from './independent-gateway.mjs';
import { createDesktopGatewayConfig } from './gateway-env.mjs';
import { startGateway } from './gateway-process.mjs';

const linux = { skip: process.platform !== 'linux', timeout: 30_000 };
async function profile(t, extraEnv = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'kcoder-host-'));
  const gatewayRoot = join(root, 'gateway');
  const web = join(root, 'web');
  await mkdir(gatewayRoot, { mode: 0o700 });
  await mkdir(web);
  await writeFile(join(web, 'index.html'), '<html><head></head><body>Owned Gateway</body></html>');
  const windows = process.platform === 'win32';
  if (windows) {
    // Elevated logins can default to Administrators ownership. Secure only
    // this new, empty test directory before initializing the real ledger.
    const { secureWindowsRunState } = await import('../e2e/harness/windows-state-directory.mjs');
    const fresh = join(root, 'state');
    await mkdir(fresh);
    await secureWindowsRunState(fresh, root);
    await rename(fresh, join(gatewayRoot, 'mobile-device-auth'));
  }
  const system = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(SystemRoot|WINDIR|SystemDrive|Path|ComSpec|PATHEXT|ProgramFiles|ProgramData|KCODER_TARGET_DIR|CARGO_TARGET_DIR|KCODER_STUDIO_KCODER_BIN)$/i.test(name)));
  const env = {
    ...(windows ? { ...system, TMP: root, TEMP: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
      KCODER_STUDIO_WINDOWS_BACKGROUND_PILOT: '1' } : {}),
    ...(process.platform === 'darwin' ? { KCODER_STUDIO_MACOS_BACKGROUND_PILOT: '1' } : {}),
    HOME: root, XDG_CONFIG_HOME: root, TMPDIR: root, NODE_ENV: 'test',
    KCODER_HOME: join(root, 'profile'), KCODER_CONFIG_DIR: join(root, 'profile'),
    KCODER_STUDIO_DATA_DIR: gatewayRoot, KCODER_STUDIO_SERVERS_STORE: join(gatewayRoot, 'servers.json'),
    KCODER_STUDIO_DESKTOP_USER_DATA_DIR: join(root, 'desktop'), KCODER_STUDIO_WORKSPACE: root,
    KCODER_STUDIO_RENDERER_MODE: 'static', KCODER_STUDIO_WEB_ROOT: web,
    KCODER_STUDIO_DESKTOP_HOST: '1', ...extraEnv,
  };
  const owners = [];
  // A released child no longer holds Electron's event loop. Keep the test
  // alive until its original process emits an authoritative exit.
  const keepAlive = setInterval(() => {}, 1000);
  const options = {
    ownedShutdown: true, stopGraceMs: 20_000, timeoutMs: windows ? 45_000 : 10_000, workspaceTrust: windows,
    inheritParentEnv: false, env,
    privateEnvironment: { KCODER_NATIVE_CONNECTIVITY_BINDING_V1: Buffer.from('{}').toString('base64url') },
  };
  const start = async (decide = () => assert.fail('Unexpected previous host'), overrides = {}) => {
    const configured = await createDesktopGatewayConfig({ ...env, ...overrides });
    const owner = await startGateway({ ...options, independent: { decide }, ...configured });
    if (owner) owners.push(owner);
    return owner;
  };
  t.after(async () => {
    let timer;
    try {
      for (const owner of owners.reverse()) await owner.stop();
      if (options.externalOwner || owners.some(owner => owner.released)) await reconnectDesktopGateway({
        root: gatewayRoot, decide: () => 'stop',
        scope: desktopOwner({ dataRoot: env.KCODER_CONFIG_DIR, desktopRoot: env.KCODER_STUDIO_DESKTOP_USER_DATA_DIR, gatewayRoot }),
      });
      await Promise.race([
        Promise.all(owners.map(owner => owner.exit)),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Gateway still live')), 5000); }),
      ]);
      await rm(root, { recursive: true, force: true });
    } finally {
      clearTimeout(timer);
      clearInterval(keepAlive);
    }
  });
  async function exitParent(leave) {
    const child = fork(new URL('./fixtures/independent-gateway-owner.mjs', import.meta.url), [], {
      env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, execArgv: [],
    });
    const closed = once(child, 'close');
    let observed;
    child.once('message', value => { observed = value; });
    const timeout = setTimeout(() => child.kill(), 60_000);
    try {
      child.send({ options, leave });
      const [code] = await closed;
      assert.equal(code, 0);
      assert.ok(observed?.pid);
      options.externalOwner = leave;
      return observed;
    } finally { clearTimeout(timeout); }
  }
  return { root, gatewayRoot, start, exitParent };
}

const auth = owner => ({ cookie: 'kcoder_studio_session=' + owner.cookieValue });
const servers = owner => fetch(owner.baseUrl + '/api/servers', { headers: auth(owner) });

test('ordinary desktop exit drains its Gateway and never opens a control listener', linux, async t => {
  const { start, gatewayRoot } = await profile(t);
  const first = await start();
  assert.equal((await servers(first)).status, 200);
  assert.equal((await first.background.status()).mode, 'foreground');
  await assert.rejects(lstat(join(gatewayRoot, '.desktop-host', 'owner.sock')), { code: 'ENOENT' });
  await first.stop();
  assert.deepEqual(await first.exit, { code: 0, signal: null });
});

test('consent retains the same authenticated Gateway across exits, fences competing owners and drains on revoke', linux, async t => {
  const { start, gatewayRoot } = await profile(t);
  const original = await start();
  const status = await original.background.status();
  await assert.rejects(original.background.leave(status, 0));
  await assert.rejects(original.background.leave(status, 61));
  await assert.rejects(original.background.leave({ ...status, generation: 'wrong' }, 15));
  await original.background.leave(status, 15);
  await original.stop();
  assert.equal(original.released, true);
  assert.equal((await servers(original)).status, 200);
  const socket = await lstat(join(gatewayRoot, '.desktop-host', 'owner.sock'));
  assert.ok(socket.isSocket());
  assert.equal(socket.mode & 0o777, 0o600);
  assert.equal(await start(previous => {
    assert.equal(previous.mode, 'background');
    assert.equal(previous.pid, original.pid);
    assert.equal(previous.compatible, false);
    assert.equal(JSON.stringify(previous).includes(original.cookieValue), false);
    return 'cancel';
  }, { KCODER_STUDIO_WORKSPACE: gatewayRoot }), null);
  await assert.rejects(start(() => 'stop', { KCODER_STUDIO_DESKTOP_USER_DATA_DIR: gatewayRoot }));
  assert.equal((await servers(original)).status, 200);
  const next = await start(previous => {
    assert.equal(previous.compatible, true);
    assert.ok(previous.expiresAt > Date.now());
    return 'attach';
  });
  assert.equal(next.pid, original.pid);
  assert.equal(next.baseUrl, original.baseUrl);
  assert.equal((await servers(next)).status, 200);
  await next.renewSession();
  await assert.rejects(start(() => 'attach'));
  await assert.rejects(next.background.leave(status, 15));
  const resumed = await next.background.status();
  assert.notEqual(resumed.generation, status.generation);
  await next.background.leave(resumed, 15);
  assert.equal(await start(() => 'stop'), null);
  assert.deepEqual(await original.exit, { code: 0, signal: null });
});

test('logout revokes unattended authority and does not renew the original session', linux, async t => {
  const { start } = await profile(t);
  const original = await start();
  await original.background.leave(await original.background.status(), 15);
  const result = await fetch(original.baseUrl + '/logout', { method: 'POST', headers: auth(original), redirect: 'manual' });
  assert.equal(result.status, 303);
  assert.deepEqual(await original.exit, { code: 0, signal: null });
});

test('expiry of the authorizing session bounds an unattended grant', linux, async t => {
  const { start } = await profile(t, { KCODER_STUDIO_AUTH_SESSION_TTL_MS: '1800' });
  const original = await start();
  const before = Date.now();
  await original.background.leave(await original.background.status(), 15);
  assert.deepEqual(await original.exit, { code: 0, signal: null });
  assert.ok(Date.now() - before < 8000);
});

test('stale control endpoint requires explicit reconciliation after a crash', linux, async t => {
  const { start } = await profile(t);
  const original = await start();
  await original.background.leave(await original.background.status(), 15);
  process.kill(original.pid, 'SIGKILL');
  assert.equal((await original.exit).signal, 'SIGKILL');
  assert.equal(await start(previous => {
    assert.equal(previous.mode, 'unknown');
    return 'cancel';
  }), null);
  const fresh = await start(() => 'recover');
  assert.notEqual(fresh.pid, original.pid);
  assert.equal((await servers(fresh)).status, 200);
});

test('control directory symlink never redirects desktop ownership', linux, async t => {
  const { start, root, gatewayRoot } = await profile(t);
  await symlink(root, join(gatewayRoot, '.desktop-host'));
  await assert.rejects(start());
  await assert.rejects(lstat(join(root, 'owner.sock')), { code: 'ENOENT' });
});

test('100 competing desktop handoffs admit one foreground owner each, never duplicate the Gateway', linux, async t => {
  const { start } = await profile(t);
  const original = await start();
  let current = original;
  for (let round = 0; round < 100; round++) {
    await current.background.leave(await current.background.status(), 15);
    let count = 0;
    const barrier = Promise.withResolvers();
    const compete = async () => {
      if (++count === 2) barrier.resolve();
      await barrier.promise;
      return 'attach';
    };
    const attempts = await Promise.allSettled([start(compete), start(compete)]);
    const winners = attempts.filter(value => value.status === 'fulfilled');
    assert.equal(winners.length, 1, 'round ' + round);
    current = winners[0].value;
    assert.equal(current.pid, original.pid);
  }
  await current.stop();
  assert.deepEqual(await original.exit, { code: 0, signal: null });
});

test('a detached Gateway still holds its storage lease and refuses concurrent migration', linux, async t => {
  const { loadStorageNative } = await import('../src/storage-lease.mjs');
  const { start, gatewayRoot } = await profile(t);
  const native = await loadStorageNative();
  const first = await start();
  await first.background.leave(await first.background.status(), 15);
  assert.equal(native.tryExclusive(gatewayRoot, 'kcoder-storage-writers.lock', false), null);
  assert.equal(await start(() => 'stop'), null);
  await first.exit;
  const lock = native.tryExclusive(gatewayRoot, 'kcoder-storage-writers.lock', false);
  assert.ok(lock);
  native.close(lock);
});

test('the unattended budget ends at the earlier of the chosen wall time and the original login', async () => {
  const { unattendedDeadline } = await import('../src/desktop-gateway-host.mjs');
  const now = 1000;
  const long = { expiresAt: now + 24 * 60 * 60 * 1000 };
  assert.equal(unattendedDeadline(15, long, now), now + 15 * 60_000);
  assert.equal(unattendedDeadline(60, long, now), now + 60 * 60_000);
  assert.equal(unattendedDeadline(60, { expiresAt: now + 1 }, now), now + 1);
  for (const invalid of [0, -1, 16, 120, '15', 1.5, Infinity, undefined, null]) {
    assert.throws(() => unattendedDeadline(invalid, long, now));
  }
  assert.throws(() => unattendedDeadline(15, { expiresAt: now }, now));
});

test('a native grant requires confirmation for the exact host and never treats cancel or a lost reply as acceptance', async () => {
  const { createBackgroundQuitCommand } = await import('./independent-gateway-dialog.mjs');
  let approvals = 0, quits = 0, errors = 0;
  const original = { background: {
    status: async () => ({ pid: 123, projects: ['graph-1'], turns: 1 }),
    leave: async (_status, minutes) => {
      assert.equal(minutes, 15);
      if (++approvals === 1) throw new Error('unconfirmed');
    },
  } };
  let owner = original;
  let choice = 0;
  const command = createBackgroundQuitCommand({
    dialog: {
      showMessageBox: async (_window, prompt) => {
        assert.equal(prompt.cancelId, 0);
        assert.equal(prompt.defaultId, 0);
        assert.match(prompt.detail, /graph-1/);
        assert.match(prompt.detail, /Approvals stay manual/);
        if (choice === 'changed') owner = {};
        return { response: choice === 'changed' ? 1 : choice };
      },
      showErrorBox: () => errors++,
    },
    current: () => owner, getLocale: () => 'en', window: () => ({}), quit: () => quits++,
  });
  await command();
  choice = 'changed';
  await command();
  assert.equal(approvals, 0);
  owner = original;
  choice = 1;
  await command();
  assert.equal(quits, 0);
  assert.equal(errors, 1);
  await Promise.all([command(), command()]);
  assert.equal(approvals, 2);
  assert.equal(quits, 1);
});

test('Windows host pipe uses an explicit user ACL and never passes messages on the command line', () => {
  const profile = randomBytes(32).toString('hex');
  const command = windowsPipeCommand(profile, true, 'C:\\Windows');
  assert.equal(command.program, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  const script = Buffer.from(command.args.at(-1), 'base64').toString('utf16le');
  assert.match(script, /SetAccessRuleProtection\(\$true,\$false\)/);
  assert.match(script, /PIPE_REJECT_REMOTE_CLIENTS=8/);
  assert.match(script, /FILE_FLAG_FIRST_PIPE_INSTANCE=0x80000/);
  assert.match(script, /GetOwner\(/);
  assert.match(script, /TokenImpersonationLevel\]::Identification/);
  assert.doesNotMatch(script, /kcoder_studio_session|KCODER_STUDIO_AUTH_TOKEN/i);
  assert.equal(command.options.windowsHide, true);
  assert.throws(() => windowsPipeCommand('not-a-profile', true, 'C:\\Windows'));
});

const windows = { skip: process.platform !== 'win32', timeout: 90_000 };

test('Windows host private user pipe passes bounded messages and closes its owned helpers', windows, async t => {
  const profile = randomBytes(32).toString('hex');
  const errors = [];
  const host = await listenWindowsHost(profile, stream => {
    stream.once('error', error => errors.push(error));
    stream.on('data', data => stream.write(data));
  }, () => errors.push('host closed'));
  let client;
  t.after(async () => { host.close(); client?.end(); await host.drained(); });
  client = await connectWindowsPipe(profile);
  const reply = once(client, 'data');
  client.write('owned pipe\n');
  const [frame] = await reply;
  assert.equal(frame.toString(), 'owned pipe\n');
  assert.deepEqual(errors, []);
});

test('Windows host keeps one login across explicit exit, reattaches and drains through its private user pipe', windows, async t => {
  const { start, gatewayRoot } = await profile(t);
  const original = await start();
  assert.equal((await servers(original)).status, 200);
  const initial = await original.background.status();
  await original.background.leave(initial, 15);
  await original.stop();
  assert.equal((await servers(original)).status, 200);
  const resumed = await start(status => {
    assert.equal(status.mode, 'background');
    assert.equal(status.pid, original.pid);
    assert.equal(status.compatible, true);
    return 'attach';
  });
  assert.equal(resumed.pid, original.pid);
  assert.equal((await servers(resumed)).status, 200);
  await resumed.renewSession();
  const trust = await resumed.workspaceTrust('inspect', { serverId: 'unregistered', path: gatewayRoot });
  assert.equal(trust.status, 'unsupported');
  await resumed.background.leave(await resumed.background.status(), 15);
  assert.equal(await start(() => 'stop'), null);
  assert.deepEqual(await original.exit, { code: 0, signal: null });
});

test('independent host survives a real parent process exit only after one-time confirmation',
  { skip: !['linux', 'win32', 'darwin'].includes(process.platform), timeout: 120_000 }, async t => {
    const { start, exitParent } = await profile(t);
    const plain = await exitParent(false);
    const alive = origin => fetch(origin + '/livez', { signal: AbortSignal.timeout(2000) }).then(response => response.ok, () => false);
    assert.equal(await alive(plain.origin), false);
    const granted = await exitParent(true);
    assert.equal(await alive(granted.origin), true);
    const resumed = await start(status => {
      assert.equal(status.pid, granted.pid);
      return 'attach';
    });
    assert.equal(resumed.pid, granted.pid);
    assert.equal(resumed.baseUrl, granted.origin);
    assert.equal((await servers(resumed)).status, 200);
    await resumed.stop();
    assert.equal(await alive(granted.origin), false);
  });

test('a changed review policy, assignment toggle or explicit login revision can only stop the previous host', linux, async t => {
  const { start, root } = await profile(t);
  const file = join(root, 'explicit-auth');
  const initialToken = randomBytes(32).toString('base64url');
  await writeFile(file, initialToken, { mode: 0o600 });
  const original = {
    KCODER_STUDIO_DESKTOP_AUTH_TOKEN_FILE: file, KCODER_TEAM_REVIEW_POLICY: 'strict', KCODER_TEAM_ASSIGNMENT: '1',
  };
  const first = await start(undefined, original);
  await first.background.leave(await first.background.status(), 15);
  const denied = async overrides => {
    let inspected = false;
    await assert.rejects(start(previous => {
      inspected = true;
      assert.equal(previous.compatible, false);
      assert.equal(JSON.stringify(previous).includes(initialToken), false);
      return 'attach';
    }, { ...original, ...overrides }));
    assert.equal(inspected, true);
    assert.equal((await servers(first)).status, 200);
  };
  await denied({ KCODER_TEAM_REVIEW_POLICY: 'changed' });
  await denied({ KCODER_TEAM_ASSIGNMENT: '0' });
  await denied({ KCODER_STUDIO_DESKTOP_AUTH_TOKEN_FILE: undefined });
  const exact = await start(() => 'attach', original);
  await exact.background.leave(await exact.background.status(), 15);
  await writeFile(file, randomBytes(32).toString('base64url'));
  await denied({});
  assert.equal(await start(() => 'stop', original), null);
  assert.deepEqual(await first.exit, { code: 0, signal: null });
});
