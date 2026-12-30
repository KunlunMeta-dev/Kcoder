import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { startSourceDesktop, windowsDesktopTemporaryDirectory } from './source-desktop.mjs';
import { basename, join, resolve } from 'node:path';

function fixture({ failConnect = false } = {}) {
  const calls = [], cleanup = [];
  const child = { stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, signalCode: null };
  const page = { url: () => 'http://127.0.0.1:32111/',
    waitForLoadState: async state => { calls.push(['load-state', state]); } };
  const context = {
    pathInState: name => `/owned/state/${name}`,
    isolatedEnvironment: env => env,
    spawnOwned(label, binary, args, options) {
      calls.push(['spawn', label, binary, args, options]);
      queueMicrotask(() => child.stderr.emit('data', 'DevTools listening on ws://127.0.0.1:32112/devtools/browser/owned\n'));
      return child;
    },
    registerPort: (label, port) => calls.push(['port', label, port]),
    addCleanup: (label, action) => cleanup.push([label, action]),
    writeArtifactJson: async (name, value) => { calls.push(['artifact', name, value]); },
    stopOwned: async label => { calls.push(['stop', label]); },
  };
  const dependencies = {
    platform: 'linux', noSandbox: true, requireSandbox: false, executable: async path => path,
    readWindowsAccount: async () => ({ userProfile: 'C:\\actual\\profile',
      appData: 'C:\\actual\\roaming', localAppData: 'C:\\actual\\local' }),
    inspectTargets: async () => [],
    prepareStore: async (_context, directory) => directory,
    connect: async () => {
      if (failConnect) throw new Error('fixture connection failure');
      return { contexts: () => [{ pages: () => [page] }], close: async () => { calls.push(['disconnect']); } };
    },
  };
  return { context, dependencies, calls, cleanup, child };
}
function ownedDisplay(value, { registered = true, authority = '/owned/state/display.xauthority', display = ':91', exitCode = null, signalCode = null } = {}) {
  const child = Object.assign(new EventEmitter(), { pid: 991, exitCode, signalCode });
  value.context.stateDir = '/owned/state';
  value.context.processes = new Map(registered ? [['electron-display', { child, stopped: false, stopPromise: null, spawnError: null }]] : []);
  return { display, authority, child };
}
const options = { label: 'gallery', profile: '/owned/state/profile', servers: '/owned/state/servers.json', workspace: '/owned/state/workspace' };

test('relocated portable preview executes its copied host and renderer with an explicit Native', async () => {
  const { context, dependencies, calls, cleanup } = fixture();
  const sourceAppRoot = resolve('owned-preview/apps/kcoder-studio');
  const native = resolve('owned-preview/bin/kcoder.exe');
  const inheritedRenderer = process.env.KCODER_E2E_RENDERER_ROOT;
  delete process.env.KCODER_E2E_RENDERER_ROOT;
  try {
    await startSourceDesktop(context, { ...options, sourceAppRoot, kcoderBin: native }, dependencies);
    const spawn = calls.find(call => call[0] === 'spawn');
    assert.ok(spawn[3].includes(resolve(sourceAppRoot, 'desktop/main.mjs')));
    assert.equal(spawn[4].cwd, sourceAppRoot);
    assert.equal(spawn[4].env.KCODER_STUDIO_WEB_ROOT, resolve(sourceAppRoot, 'renderer/dist'));
    assert.equal(spawn[4].env.KCODER_STUDIO_KCODER_BIN, native);
    for (const [, close] of cleanup.reverse()) await close();
  } finally {
    if (inheritedRenderer !== undefined) process.env.KCODER_E2E_RENDERER_ROOT = inheritedRenderer;
  }
  await assert.rejects(() => startSourceDesktop(context, { ...options, sourceAppRoot: 'relative', kcoderBin: native }, dependencies), /Relocated preview/);
  await assert.rejects(() => startSourceDesktop(context, { ...options, sourceAppRoot }, dependencies), /Relocated preview/);
});

test('owned output observations start before CDP readiness and continue for the host lifetime', async () => {
  const { context, dependencies, child, cleanup } = fixture();
  const chunks = [];
  await startSourceDesktop(context, { ...options, observeOutput: bytes => chunks.push(String(bytes)) }, dependencies);
  child.stdout.emit('data', Buffer.from('owned stdout\n'));
  child.stderr.emit('data', Buffer.from('owned stderr\n'));
  assert.ok(chunks[0].startsWith('DevTools listening on '));
  assert.deepEqual(chunks.slice(-2), ['owned stdout\n', 'owned stderr\n']);
  for (const [, close] of cleanup.reverse()) await close();
});

test('Windows temporary directories fit Native Git aliases at the observed installed run depth', () => {
  const state = 'D:\\kcoder-ar-107c53075-8b50ad7d\\source\\target\\test\\apps\\kcoder-studio\\e2e\\suites\\browser\\workspace-file-read-refresh.e2e.mjs\\20261027-084640.789Z\\state';
  const context = { pathInState: name => `${state}\\${name}` };
  const directory = windowsDesktopTemporaryDirectory(context, 'workspace-file-read-electron');
  assert.ok(Buffer.byteLength(`${state}\\workspace-file-read-electron-temporary\\kg-${'a'.repeat(32)}\\g`) > 219);
  assert.ok(Buffer.byteLength(`${directory}\\kg-${'a'.repeat(32)}\\g`) <= 219);
  assert.ok(directory.startsWith(`${state}\\`));
  assert.equal(windowsDesktopTemporaryDirectory(context, 'workspace-file-read-electron'), directory);
  assert.notEqual(windowsDesktopTemporaryDirectory(context, 'comparison-electron'), directory);
  assert.throws(() => windowsDesktopTemporaryDirectory({ pathInState: name => `${state}\\${'深'.repeat(20)}\\${name}` }, 'desktop'), /shorter checkout path/);
});

test('pinned packaged Windows Native captures and reads a real long-path mutation', {
  skip: process.platform !== 'win32' || !process.env.KCODER_E2E_STATE_NATIVE_BIN,
}, async () => {
  const { mkdir, readFile, readdir } = await import('node:fs/promises');
  const { resolve } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { runE2E } = await import('./run-context.mjs');
  const { hashExecutableFile } = await import('./owned-executable-provenance.mjs');
  const { waitForStdioChildClose } = await import('./app-server-stdio.mjs');
  const { startApprovalModelFixture } = await import('./approval-model.mjs');
  await runE2E(import.meta.url, {
    testId: 'windows-packaged-native-short-temp-long-workspace', tier: 'full-integration', retainSuccessLogs: true,
    modelPolicy: 'deterministic local tool/protocol fixture; pinned packaged Native snapshot/diff; no model-quality claim',
  }, async context => {
    const binary = await hashExecutableFile(process.env.KCODER_E2E_STATE_NATIVE_BIN);
    assert.match(process.env.KCODER_E2E_STATE_NATIVE_SHA256 ?? '', /^[a-f0-9]{64}$/);
    assert.equal(binary.sha256, process.env.KCODER_E2E_STATE_NATIVE_SHA256);
    const workspace = context.pathInState('workspaces/workspace-file-read');
    const profileName = 'review-config';
    const profile = context.pathInState(profileName);
    const temporary = windowsDesktopTemporaryDirectory(context, 'native-git-regression');
    for (const path of [workspace, profile, temporary]) await mkdir(path, { recursive: true });
    let snapshotObservation = null, snapshotObservationError = null;
    const model = await startApprovalModelFixture(context, { responseSteps: ({ requestNumber }) => {
      if (requestNumber === 1) return [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'owned-write', type: 'function', function: {
        name: 'write', arguments: JSON.stringify({ file_path: 'result.txt', content: 'Owned Native long-path result\n' }),
      } }] }, finishReason: 'tool_calls' }];
      // The repository exists until turn finalization. Hold the terminal fixture
      // response while observing it; successful cleanup must not falsify coverage.
      void readdir(context.stateDir, { recursive: true }).then(paths => {
        snapshotObservation = { longestSnapshotPathBytes: Math.max(0, ...paths
          .filter(path => path.includes('snapshot-repository-'))
          .map(path => Buffer.byteLength(resolve(context.stateDir, path)))) };
      }).catch(error => { snapshotObservationError = error; snapshotObservation = { longestSnapshotPathBytes: 0 }; });
      return [{ ready: () => snapshotObservation !== null,
        delta: { role: 'assistant', content: 'OWNED_CAPTURE_COMPLETE' }, finishReason: 'stop' }];
    },
    });
    await context.writeStateJson(`${profileName}/credentials.json`, { 'snapshot-fixture': { type: 'api', key: 'owned-local-fixture' } });
    const settingsPath = await context.writeStateJson(`${profileName}/settings.json`, {
      integrations: { office: { enabled: true } },
      permission_mode: 'accept_edits', permission_rules: [{ tool: 'write', input_pattern: 'file_path=result.txt', action: 'allow' }],
      active_provider: 'snapshot-fixture', providers: { 'snapshot-fixture': {
        api_format: 'openai_chat_completions', endpoint: model.baseUrl, default_model: 'snapshot-fixture',
        context_window_tokens: 128000, output_headroom_tokens: 8192, max_output_tokens: 8192,
        request_timeout_secs: 30, no_proxy: true, extra_body: {},
      } },
    });
    const originalSettings = await readFile(settingsPath);
    // The owned Node worker and its Native child inherit the supervisor's Job.
    // The supervisor stdin remains its control channel, separate from Native JSONL.
    const child = context.spawnOwned('packaged-native-snapshot', process.execPath, [
      fileURLToPath(new URL('windows-short-temp-native.mjs', import.meta.url)), binary.path, workspace,
      context.pathInState('capture.json'),
    ], {
      cwd: context.stateDir, env: context.isolatedEnvironment({
        KCODER_CONFIG_DIR: profile, TEMP: temporary, TMP: temporary, TMPDIR: temporary,
      }),
    });
    const closed = await waitForStdioChildClose(child, 90000);
    assert.equal(closed.code, 0, 'inspect packaged-native-snapshot.log for the actual Native failure');
    assert.deepEqual(await readFile(settingsPath), originalSettings, 'startup must preserve the existing Office configuration');
    const result = JSON.parse(await readFile(context.pathInState('capture.json'), 'utf8'));
    await context.writeArtifactJson('packaged-native-capture.json', { binary: { path: binary.path, sha256: binary.sha256 }, temporary, workspace,
      existingOfficeConfiguration: { enabled: true, unchanged: true }, ...result, ...snapshotObservation });
    assert.equal(result.realNativeSnapshot, true);
    assert.equal(result.realDiffReadable, true);
    assert.equal(snapshotObservationError, null);
    assert.ok(snapshotObservation?.longestSnapshotPathBytes > 219, 'exercise actual private snapshot Git path aliases');
    assert.equal(model.requests.length, 2);
    return { ...result, providerRequests: model.requests.length };
  });
});

test('source host owns its process, private profile and dynamic CDP; repeated cleanup is safe', async () => {
  const value = fixture();
  const desktop = await startSourceDesktop(value.context, options, value.dependencies);
  const spawn = value.calls.find(call => call[0] === 'spawn');
  assert.equal(spawn[2], '/usr/bin/xvfb-run', 'the default source path keeps its owned xvfb-run wrapper');
  assert.equal(spawn[4].env.KCODER_CONFIG_DIR, '/owned/state/profile');
  assert.equal(spawn[4].env.KCODER_STUDIO_DESKTOP_USER_DATA_DIR, '/owned/state/gallery-profile');
  assert.ok(spawn[3].includes('--remote-debugging-port=0'));
  assert.ok(spawn[3].includes('--no-sandbox'), 'Linux retains its explicit isolated-root opt-in');
  assert.deepEqual(value.calls.find(call => call[0] === 'port'), ['port', 'gallery-cdp', 32112]);
  await desktop.stop(); await desktop.stop();
  for (const [, action] of value.cleanup) await action();
  assert.equal(value.calls.filter(call => call[0] === 'stop').length, 1);
  assert.equal(value.calls.filter(call => call[0] === 'disconnect').length, 1);
});

test('personal storage selection leaves storage paths to the owned HOME selection', async () => {
  const value = fixture();
  const desktop = await startSourceDesktop(value.context, { ...options, usePersonalStorageSelection: true, env: {
    HOME: '/unowned/home', USERPROFILE: '/unowned/profile', KCODER_E2E_FIXTURE: 'preserved',
  } }, value.dependencies);
  const env = value.calls.find(call => call[0] === 'spawn')[4].env;
  assert.equal(env.HOME, '/owned/state/home');
  assert.equal(env.USERPROFILE, '/owned/state/home');
  assert.equal(env.KCODER_E2E_FIXTURE, 'preserved');
  assert.equal(Object.hasOwn(env, 'KCODER_CONFIG_DIR'), false);
  assert.equal(Object.hasOwn(env, 'KCODER_STUDIO_DESKTOP_USER_DATA_DIR'), false);
  assert.equal(env.KCODER_STUDIO_SERVERS_FILE, options.servers);
  await desktop.stop();
});

test('personal storage selection rejects caller storage overrides before spawning', async () => {
  for (const name of ['KCODER_CONFIG_DIR', 'KCODER_STUDIO_DESKTOP_USER_DATA_DIR']) {
    const value = fixture();
    await assert.rejects(startSourceDesktop(value.context, { ...options, usePersonalStorageSelection: true,
      env: { [name]: '/unowned/storage' },
    }, value.dependencies), /cannot be combined with explicit storage directory overrides/);
    assert.equal(value.calls.length, 0);
  }
});

test('source desktop can seed a shared legacy userData root inside its RunContext', async () => {
  const value = fixture();
  const desktopProfile = '/owned/state/home/.config/kcoder-studio';
  const desktop = await startSourceDesktop(value.context, { ...options, desktopProfile }, value.dependencies);
  const env = value.calls.find(call => call[0] === 'spawn')[4].env;
  assert.equal(env.KCODER_CONFIG_DIR, options.profile);
  assert.equal(env.KCODER_STUDIO_DESKTOP_USER_DATA_DIR, value.context.pathInState(join('home', '.config', 'kcoder-studio')));
  await desktop.stop();
});

test('explicit desktop profile rejects foreign roots and incompatible host modes before spawning', async () => {
  for (const patch of [
    { desktopProfile: '/foreign/profile' }, { desktopProfile: '/owned/state' },
    { desktopProfile: '/owned/state/../foreign' }, { desktopProfile: 'relative/profile' },
    { desktopProfile: '/owned/state/profile', usePersonalStorageSelection: true },
    { desktopProfile: '/owned/state/profile', installedDirectory: '/installed' },
  ]) {
    const value = fixture();
    await assert.rejects(startSourceDesktop(value.context, { ...options, ...patch }, value.dependencies), /Explicit desktop profile/);
    assert.equal(value.calls.length, 0);
  }
});

test('source desktop reuses a live RunContext-owned display without owning its lifecycle', async () => {
  const value = fixture();
  const display = ownedDisplay(value);
  const desktop = await startSourceDesktop(value.context, { ...options, ownedDisplay: display, env: {
    DISPLAY: ':unowned', XAUTHORITY: '/unowned/xauthority',
  } }, value.dependencies);
  const spawn = value.calls.find(call => call[0] === 'spawn');
  assert.equal(basename(spawn[2]), 'electron');
  assert.notEqual(spawn[2], '/usr/bin/xvfb-run');
  assert.ok(spawn[3].some(argument => argument.endsWith(join('desktop', 'main.mjs'))));
  assert.equal(spawn[4].env.DISPLAY, display.display);
  assert.equal(spawn[4].env.XAUTHORITY, display.authority);
  await desktop.stop();
  assert.deepEqual(value.calls.filter(call => call[0] === 'stop').map(call => call[1]), ['gallery']);
  assert.equal(display.child.exitCode, null, 'desktop cleanup leaves the independently owned display running');
});

test('owned display rejects cross-run, dead, out-of-state and Windows displays before spawning', async () => {
  const foreign = fixture();
  await assert.rejects(startSourceDesktop(foreign.context, { ...options, ownedDisplay: ownedDisplay(foreign, { registered: false }) }, foreign.dependencies),
    /does not belong to this RunContext/);
  assert.equal(foreign.calls.length, 0);

  const dead = fixture();
  await assert.rejects(startSourceDesktop(dead.context, { ...options, ownedDisplay: ownedDisplay(dead, { signalCode: 'SIGTERM' }) }, dead.dependencies),
    /must still be live/);
  assert.equal(dead.calls.length, 0);

  const external = fixture();
  await assert.rejects(startSourceDesktop(external.context, { ...options, ownedDisplay: ownedDisplay(external, { authority: '/outside/xauthority' }) }, external.dependencies),
    /authority must be inside this RunContext state directory/);
  assert.equal(external.calls.length, 0);

  const windows = fixture();
  await assert.rejects(startSourceDesktop(windows.context, { ...options, ownedDisplay: ownedDisplay(windows) },
    { ...windows.dependencies, platform: 'win32', noSandbox: false }), /only be used by a Linux source desktop/);
  assert.equal(windows.calls.length, 0);
});

test('owned display is rechecked after async host resolution before Electron starts', async () => {
  const value = fixture();
  const display = ownedDisplay(value);
  value.dependencies.executable = async path => {
    if (basename(path) === 'electron') display.child.exitCode = 0;
    return path;
  };
  await assert.rejects(startSourceDesktop(value.context, { ...options, ownedDisplay: display }, value.dependencies), /must still be live/);
  assert.equal(value.calls.length, 0);
});

test('an explicit source startup deadline retains diagnostics and releases the owned host', async () => {
  const value = fixture();
  value.dependencies.connect = async () => ({
    contexts: () => [{ pages: () => [{ url: () => 'data:text/html,startup' }] }],
    close: async () => { value.calls.push(['disconnect']); },
  });
  await assert.rejects(startSourceDesktop(value.context, { ...options, startTimeoutMs: 150 },
    value.dependencies), /Timed out waiting for source desktop page/);
  assert.ok(value.calls.some(call => call[0] === 'artifact' && call[1] === 'gallery-startup-targets.json'));
  for (const [, action] of [...value.cleanup].reverse()) await action();
  assert.equal(value.calls.filter(call => call[0] === 'stop').length, 1);
  assert.equal(value.calls.filter(call => call[0] === 'disconnect').length, 1);
});

test('the explicit startup deadline also bounds migration before Electron CDP becomes ready', async () => {
  const value = fixture();
  value.context.spawnOwned = (label, binary, args, options) => {
    value.calls.push(['spawn', label, binary, args, options]);
    return { stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, signalCode: null };
  };
  await assert.rejects(startSourceDesktop(value.context, { ...options, startTimeoutMs: 20 }, value.dependencies),
    /Timed out waiting for source desktop CDP/);
  assert.equal(value.calls.some(call => call[0] === 'port'), false);
});

test('a confirmed Gateway startup exit fails immediately and retains owned diagnostics', async () => {
  const value = fixture();
  value.dependencies.connect = async () => ({ contexts: () => [], close: async () => {} });
  const originalSpawn = value.context.spawnOwned;
  value.context.spawnOwned = (...args) => {
    const child = originalSpawn(...args);
    queueMicrotask(() => child.stderr.emit('data', 'Error: KCoder Studio gateway exited before startup (code=1, signal=null)'));
    return child;
  };
  await assert.rejects(startSourceDesktop(value.context, { ...options, startTimeoutMs: 20_000 }, value.dependencies),
    /Gateway startup failed/);
  assert.ok(value.calls.some(call => call[0] === 'artifact' && call[1] === 'gallery-startup-targets.json'));
  for (const [, action] of [...value.cleanup].reverse()) await action();
  assert.equal(value.calls.filter(call => call[0] === 'stop').length, 1);
});

test('source host requires a supported display and a single explicit Linux sandbox policy', async () => {
  const value = fixture();
  await assert.rejects(startSourceDesktop(value.context, options, { ...value.dependencies, noSandbox: false }), /UNMET_PREREQUISITE/);
  await assert.rejects(startSourceDesktop(value.context, options, { ...value.dependencies, requireSandbox: true }), /exactly one/);
  await assert.rejects(startSourceDesktop(value.context, options, { ...value.dependencies, platform: 'darwin' }), /UNMET_PREREQUISITE/);
  assert.equal(value.calls.length, 0);
});

test('Linux source Electron keeps sandbox enabled when explicitly required', async () => {
  const { context, dependencies, calls, cleanup } = fixture();
  await startSourceDesktop(context, options, { ...dependencies, noSandbox: false, requireSandbox: true });
  const [, , , args] = calls.find(call => call[0] === 'spawn');
  assert.equal(args.includes('--no-sandbox'), false);
  assert.equal(args.includes('--disable-setuid-sandbox'), false);
  for (const [, close] of cleanup.reverse()) await close();
});

test('Windows host uses only its owned wrapper, protected profile/temp and required window receipt', async () => {
  const value = fixture();
  const previous = process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN;
  process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN = 'C:\\owned\\supervisor.exe';
  let closed = false;
  const receipt = { owner: 'fixture-owner', nativeWindow: { hwnd: '0x123', visible: true } };
  const prepareWindows = async (_context, input) => {
    value.calls.push(['prepare-windows', input]);
    return { command: 'C:\\Windows\\powershell.exe', args: ['private-wrapper'], options: { env: input.env },
      ready: async child => { value.calls.push(['window-receipt', child]); return receipt; },
      close: async () => { if (closed) return; closed = true; value.calls.push(['release-desktop']); await value.context.stopOwned(input.label); },
    };
  };
  try {
    const desktop = await startSourceDesktop(value.context, { ...options, ownerLifetimeMs: 7200000, env: {
      APPDATA: 'C:\\personal', LOCALAPPDATA: 'C:\\personal', TEMP: 'C:\\personal', TMP: 'C:\\personal', TMPDIR: 'C:\\personal',
    } }, { ...value.dependencies, platform: 'win32', noSandbox: false, prepareWindows });
    const input = value.calls.find(call => call[0] === 'prepare-windows')[1];
    assert.equal(input.ownerLifetimeMs, 7200000);
    assert.equal(input.args.includes('--no-sandbox'), false, 'Windows must use the normal Chromium sandbox');
    assert.equal(input.args.includes('--disable-gpu-sandbox'), false);
    assert.equal(input.args.includes('--disable-gpu'), true);
    for (const [key, expected] of Object.entries({ HOME: 'C:\\actual\\profile', USERPROFILE: 'C:\\actual\\profile',
      APPDATA: 'C:\\actual\\roaming', LOCALAPPDATA: 'C:\\actual\\local' })) assert.equal(input.env[key], expected);
    assert.equal(input.env.KCODER_CONFIG_DIR, options.profile);
    assert.equal(input.env.KCODER_STUDIO_DESKTOP_USER_DATA_DIR, '/owned/state/gallery-profile');
    for (const key of ['TEMP', 'TMP', 'TMPDIR']) assert.equal(input.env[key], windowsDesktopTemporaryDirectory(value.context, options.label));
    assert.equal(value.calls.find(call => call[0] === 'spawn')[2], 'C:\\Windows\\powershell.exe');
    assert.equal(desktop.hostReceipt, receipt);
    await desktop.stop();
    for (const [, action] of [...value.cleanup].reverse()) await action();
    assert.equal(value.calls.filter(call => call[0] === 'release-desktop').length, 1);
    assert.equal(value.calls.filter(call => call[0] === 'stop').length, 1);
    assert.equal(value.calls.filter(call => call[0] === 'disconnect').length, 1);
  } finally {
    if (previous === undefined) delete process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN;
    else process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN = previous;
  }
});

test('Windows wrapper or receipt failures never fall back to an unowned display', async () => {
  const previous = process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN;
  try {
    delete process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN;
    const absent = fixture();
    await assert.rejects(startSourceDesktop(absent.context, options, { ...absent.dependencies, platform: 'win32', noSandbox: false }), /explicit Windows process supervisor/);
    assert.equal(absent.calls.length, 0);
    await assert.rejects(startSourceDesktop(absent.context, options, { ...absent.dependencies, platform: 'win32', noSandbox: true }), /normal Chromium sandbox/);
    assert.equal(absent.calls.length, 0, 'Windows sandbox opt-out must fail before spawning');
    process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN = 'C:\\owned\\supervisor.exe';
    const failed = fixture();
    await assert.rejects(startSourceDesktop(failed.context, options, { ...failed.dependencies, platform: 'win32', noSandbox: false,
      prepareWindows: async () => { throw new Error('private station unavailable'); },
    }), /private station unavailable/);
    assert.equal(failed.calls.length, 0);
    const invalid = fixture();
    await assert.rejects(startSourceDesktop(invalid.context, options, { ...invalid.dependencies, platform: 'win32', noSandbox: false,
      prepareWindows: async () => ({ command: 'private-wrapper', args: [], options: {},
        ready: async () => { throw new Error('window owner mismatch'); },
        close: async () => invalid.context.stopOwned('gallery'),
      }),
    }), /window owner mismatch/);
    for (const [, action] of [...invalid.cleanup].reverse()) await action();
    assert.equal(invalid.calls.filter(call => call[0] === 'spawn').length, 1);
    assert.equal(invalid.calls.filter(call => call[0] === 'stop').length, 1);
    assert.deepEqual(invalid.calls.find(call => call[0] === 'artifact'),
      ['artifact', 'gallery-startup-targets.json', { targets: [], pages: [] }]);
    assert.equal(invalid.calls.filter(call => call[0] === 'disconnect').length, 1);
  } finally {
    if (previous === undefined) delete process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN;
    else process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN = previous;
  }
});


test('optional fixture environment passes PATH/TMPDIR but cannot replace owned host fields', async () => {
  const value = fixture();
  const desktop = await startSourceDesktop(value.context, { ...options, kcoderBin: '/owned/state/bin/kcoder', rendererRoot: '/owned/state/dist', env: {
    PATH: '/owned/state/fixture-bin:/usr/bin', TMPDIR: '/owned/state/tmp', HOME: '/unowned/home', USERPROFILE: '/unowned/profile',
    ELECTRON_RUN_AS_NODE: '1', KCODER_CONFIG_DIR: '/unowned/config', KCODER_STUDIO_SERVERS_FILE: '/unowned/servers',
    KCODER_STUDIO_WORKSPACE: '/unowned/workspace', KCODER_STUDIO_KCODER_BIN: '/unowned/bin',
    KCODER_STUDIO_DESKTOP_USER_DATA_DIR: '/unowned/user-data', KCODER_STUDIO_WEB_ROOT: '/unowned/dist',
  } }, value.dependencies);
  const env = value.calls.find(call => call[0] === 'spawn')[4].env;
  assert.equal(env.PATH, '/owned/state/fixture-bin:/usr/bin'); assert.equal(env.TMPDIR, '/owned/state/tmp');
  assert.equal(env.HOME, '/owned/state/home'); assert.equal(env.USERPROFILE, '/owned/state/home'); assert.equal(env.ELECTRON_RUN_AS_NODE, '');
  assert.equal(env.KCODER_CONFIG_DIR, options.profile); assert.equal(env.KCODER_STUDIO_SERVERS_FILE, options.servers);
  assert.equal(env.KCODER_STUDIO_WORKSPACE, options.workspace); assert.equal(env.KCODER_STUDIO_KCODER_BIN, '/owned/state/bin/kcoder');
  assert.equal(env.KCODER_STUDIO_DESKTOP_USER_DATA_DIR, '/owned/state/gallery-profile'); assert.equal(env.KCODER_STUDIO_WEB_ROOT, '/owned/state/dist');
  await desktop.stop();
});

test('actual installed host launches its exe with packaged resources and no source main or Native override', async () => {
  const value = fixture(); const previous = process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN;
  process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN = 'C:\\owned\\supervisor.exe';
  const identity = { root: 'D:\\installed', hostPath: 'D:\\installed\\kcoder-studio.exe', nativePath: 'D:\\installed\\resources\\bin\\kcoder.exe' };
  let launch;
  try {
    const desktop = await startSourceDesktop(value.context, { ...options, servers: undefined,
      installedDirectory: identity.root, installedIdentity: { manifestSha256: 'a'.repeat(64), hostSha256: 'b'.repeat(64) }, retireNativeScope: true,
    }, { ...value.dependencies, platform: 'win32', noSandbox: false,
      prepareInstalled: async (_context, input) => { assert.equal(input.directory, identity.root); return identity; },
      prepareWindows: async (_context, input) => { launch = input; return {
        command: 'owned-wrapper', args: [], options: {}, ready: async () => ({}), close: async () => {},
      }; },
    });
    assert.equal(launch.electron, identity.hostPath);
    assert.equal(launch.cwd, identity.root);
    assert.equal(launch.nativeScope.binary, identity.nativePath);
    assert.equal(launch.args.some(argument => argument.endsWith('main.mjs')), false);
    assert.equal(launch.args.includes('--no-sandbox'), false);
    for (const key of ['KCODER_STUDIO_KCODER_BIN', 'KCODER_STUDIO_WEB_ROOT', 'KCODER_STUDIO_GATEWAY_SCRIPT']) assert.equal(launch.env[key], undefined);
    assert.equal(launch.env.KCODER_CONFIG_DIR, options.profile);
    assert.equal(desktop.installedIdentity, identity);
    assert.equal(desktop.nativeWitness, null);
    await desktop.stop();
  } finally { if (previous === undefined) delete process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN; else process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN = previous; }
});

test('installed source overrides fail before allocation; only a verified explicit Native witness is admitted', async () => {
  const previous = process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN;
  process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN = 'C:\\owned\\supervisor.exe';
  try {
    for (const patch of [{ kcoderBin: 'C:\\source\\kcoder.exe' }, { rendererRoot: 'C:\\source\\dist' },
      { servers: 'C:\\source\\servers.json' }, { env: { KCODER_STUDIO_WEB_ROOT: 'C:\\source' } },
      { env: { KCODER_STUDIO_KCODER_BIN: 'C:\\source\\kcoder.exe' } },
      { env: { KCODER_STUDIO_SERVERS: '[source]' } }, { env: { KCODER_STUDIO_GATEWAY_SCRIPT: 'C:\\source' } }]) {
      const value = fixture();
      await assert.rejects(startSourceDesktop(value.context, { ...options, servers: undefined, installedDirectory: 'D:\\installed', ...patch },
        { ...value.dependencies, platform: 'win32', noSandbox: false }), /cannot/);
      assert.equal(value.calls.length, 0);
    }
    const value = fixture(); let launch, verified = false;
    const witness = { path: '/owned/state/fixed-native-witness.exe' };
    const desktop = await startSourceDesktop(value.context, { ...options, servers: undefined, installedDirectory: 'D:\\installed', nativeWitness: witness },
      { ...value.dependencies, platform: 'win32', noSandbox: false,
        prepareInstalled: async () => ({ root: 'D:\\installed', hostPath: 'D:\\installed\\kcoder-studio.exe' }),
        verifyWitness: async (_context, _installed, requested) => { assert.equal(requested, witness); verified = true; return witness; },
        prepareWindows: async (_context, input) => { launch = input; return { command: 'owned-wrapper', args: [], options: {}, ready: async () => ({}), close: async () => {} }; },
      });
    assert.equal(verified, true);
    assert.equal(launch.env.KCODER_STUDIO_KCODER_BIN, witness.path);
    assert.equal(launch.env.KCODER_STUDIO_WEB_ROOT, undefined);
    assert.equal(desktop.nativeWitness, witness);
    await desktop.stop();
  } finally { if (previous === undefined) delete process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN; else process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN = previous; }
});

test('automatic LIFO cleanup awaits its owned host exit before closing the CDP client', async () => {
  const value = fixture(), order = [];
  let hostEnded = false;
  value.context.stopOwned = async label => {
    assert.equal(label, options.label); order.push('host-stop');
    await Promise.resolve(); hostEnded = true; order.push('host-ended');
  };
  value.dependencies.connect = async () => ({
    contexts: () => [{ pages: () => [{ url: () => 'http://127.0.0.1:32111/' }] }],
    close: async () => { order.push('cdp-close'); assert.equal(hostEnded, true, 'CDP closure depends on the original owned host ending'); },
  });
  const desktop = await startSourceDesktop(value.context, options, value.dependencies);
  for (const [, action] of [...value.cleanup].reverse()) await action();
  await desktop.stop();
  assert.deepEqual(order, ['host-stop', 'host-ended', 'cdp-close']);
});

test('Windows automatic cleanup retires inherited-pipe owners before waiting for CDP disconnect', async () => {
  const value = fixture(), order = [];
  const previous = process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN;
  process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN = 'C:\\owned\\supervisor.exe';
  let released = false, carrierRetired = false, retired = false, finished = false;
  const releaseDesktop = async () => { if (!released) { released = true; order.push('gui'); } };
  const retireNativeTasks = async () => { assert.ok(released); if (!carrierRetired) { carrierRetired = true; order.push('carrier'); } };
  const retireNative = async () => { assert.ok(carrierRetired); if (!retired) { retired = true; order.push('native'); } };
  const finish = async () => { assert.ok(retired); if (!finished) { finished = true; order.push('job'); } };
  try {
    const desktop = await startSourceDesktop(value.context, options, { ...value.dependencies,
      platform: 'win32', noSandbox: false,
      prepareWindows: async () => ({ command: 'powershell.exe', args: [], options: {},
        ready: async () => ({}), releaseDesktop, retireNativeTasks, retireNative, finish,
        close: async () => { await releaseDesktop(); await retireNativeTasks(); await retireNative(); await finish(); } }),
      connect: async () => ({ contexts: () => [{ pages: () => [{ url: () => 'http://127.0.0.1:32111/', waitForLoadState: async () => {} }] }],
        close: async () => {
          assert.ok(finished, 'CDP may wait for Native and the inherited Job pipes to exit');
          order.push('cdp');
        } }),
    });
    for (const [, action] of [...value.cleanup].reverse()) await action();
    await desktop.stop();
    assert.deepEqual(order, ['gui', 'carrier', 'native', 'job', 'cdp']);
    assert.equal(value.cleanup.filter(([label]) => label.endsWith('Native carrier')).length, 1);
    assert.equal(value.cleanup.some(([label]) => label.startsWith('retire ')), true);
    assert.equal(value.cleanup.some(([label]) => label.startsWith('finish ')), true);
  } finally {
    if (previous === undefined) delete process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN;
    else process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN = previous;
  }
});

test('an owned-host stop failure still attempts CDP closure and remains failed on repeated cleanup', async () => {
  const value = fixture(), failure = new Error('owned host exit unconfirmed'), order = [];
  value.context.stopOwned = async () => { order.push('host-stop'); throw failure; };
  value.dependencies.connect = async () => ({
    contexts: () => [{ pages: () => [{ url: () => 'http://127.0.0.1:32111/' }] }],
    close: async () => { order.push('cdp-close'); },
  });
  const desktop = await startSourceDesktop(value.context, options, value.dependencies);
  await assert.rejects(desktop.stop(), error => error === failure);
  await assert.rejects(value.cleanup.at(-1)[1](), error => error === failure);
  assert.deepEqual(order, ['host-stop', 'cdp-close']);
});

test('CDP close errors remain visible and are not retried or turned into successful cleanup', async () => {
  const value = fixture(), failure = new Error('owned CDP close unconfirmed');
  let attempts = 0;
  value.dependencies.connect = async () => ({
    contexts: () => [{ pages: () => [{ url: () => 'http://127.0.0.1:32111/' }] }],
    close: async () => { attempts++; throw failure; },
  });
  const desktop = await startSourceDesktop(value.context, options, value.dependencies);
  await assert.rejects(desktop.stop(), error => error === failure);
  await assert.rejects(value.cleanup.at(-1)[1](), error => error === failure);
  assert.equal(attempts, 1);
  assert.equal(value.calls.filter(call => call[0] === 'stop').length, 1);
});

test('owned-host and CDP cleanup failures are both retained in their original order', async () => {
  const value = fixture(), hostFailure = new Error('owned host stop failed'), cdpFailure = new Error('CDP disconnect failed');
  const order = [];
  value.context.stopOwned = async () => { order.push('host-stop'); throw hostFailure; };
  value.dependencies.connect = async () => ({
    contexts: () => [{ pages: () => [{ url: () => 'http://127.0.0.1:32111/' }] }],
    close: async () => { order.push('cdp-close'); throw cdpFailure; },
  });
  const desktop = await startSourceDesktop(value.context, options, value.dependencies);
  for (const action of [() => desktop.stop(), value.cleanup.at(-1)[1]]) {
    await assert.rejects(action(), error => error instanceof AggregateError && error.errors.length === 2 && error.errors[0] === hostFailure && error.errors[1] === cdpFailure);
  }
  assert.deepEqual(order, ['host-stop', 'cdp-close']);
});
