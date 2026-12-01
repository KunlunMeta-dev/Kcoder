import { isAbsolute, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { chromium } from '../../renderer/node_modules/@playwright/test/index.mjs';
import { appRoot, repoRoot, requireExecutable, waitFor } from './run-context.mjs';
import { prepareWindowsSourceDesktop } from './windows-source-desktop.mjs';
import { observeWindowsStoreLock } from './windows-store-lock-observation.mjs';
import { prepareWindowsDesktopStore } from './windows-desktop-store.mjs';
import { prepareInstalledDesktop, verifyInstalledNativeWitness } from './installed-desktop-identity.mjs';
import { readWindowsCurrentIdentity } from '../../src/windows-current-identity.mjs';

export function invokeDesktopMenu(page, id) {
  return page.evaluate(async command => {
    for (const menu of await window.kcoderDesktopMenu.list('en')) {
      const item = menu.entries?.find(row => row.id === command);
      if (item) { await window.kcoderDesktopMenu.invoke(menu.index, item.position); return; }
    }
    throw Error(`Product desktop menu command unavailable: ${command}`);
  }, id);
}

export function windowsDesktopTemporaryDirectory(context, label) {
  const directory = context.pathInState(`t-${createHash('sha256').update(label).digest('hex').slice(0, 12)}`);
  // Native Git aliases add a separator, "kg-", 32 hex digits and a two-byte child.
  // Git checks this path before reading core.longpaths; keep it inside owned state.
  if (Buffer.byteLength(directory) + 38 > 219)
    throw new Error('UNMET_PREREQUISITE: Windows desktop state path is too long for Native Git aliases; use a shorter checkout path');
  return directory;
}

async function inspectStartupTargets(endpoint) {
  const url = new URL(endpoint);
  url.protocol = 'http:'; url.pathname = '/json/list'; url.search = ''; url.hash = '';
  const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
  if (!response.ok) throw new Error('Owned CDP startup diagnostics unavailable');
  const targets = await response.json();
  return targets.slice(0, 32).map(target => {
    let location = '';
    try { const value = new URL(target.url); location = `${value.origin}${value.pathname}`; } catch {}
    return { type: target.type, location };
  });
}

async function inspectStartupPages(browser) {
  return Promise.all(browser.contexts().flatMap(context => context.pages()).slice(0, 8)
    .filter(page => typeof page.evaluate === 'function').map(async page => {
      let location = '';
      try { const url = new URL(page.url()); location = `${url.origin}${url.pathname}`; } catch {}
      let timer;
      try {
        const state = await Promise.race([
          page.evaluate(() => {
            const locationOnly = value => { try { const url = new URL(value, location.href); return `${url.origin}${url.pathname}`; } catch { return ''; } };
            return { readyState: document.readyState, visibility: document.visibilityState,
              rootChildren: document.getElementById('root')?.childElementCount ?? 0,
              resources: performance.getEntriesByType('resource').slice(-128).map(entry => ({
                location: locationOnly(entry.name), durationMs: Math.round(entry.duration),
                bytes: entry.transferSize, status: entry.responseStatus ?? null,
              })),
              stylesheets: Array.from(document.querySelectorAll('link[rel="stylesheet"]')).slice(0, 16)
                .map(link => ({ location: locationOnly(link.href), loaded: Boolean(link.sheet) })),
            };
          }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Startup renderer unresponsive')), 2000); }),
        ]);
        return { location, ...state };
      } catch { return { location, unavailable: true }; }
      finally { clearTimeout(timer); }
    }));
}

function assertOwnedDisplay(context, ownedDisplay, platform) {
  if (platform !== 'linux') throw new Error('Owned X display can only be used by a Linux source desktop');
  if (!ownedDisplay || typeof ownedDisplay.display !== 'string' || !/^:\d{1,5}$/.test(ownedDisplay.display)
    || typeof ownedDisplay.authority !== 'string' || !isAbsolute(ownedDisplay.authority) || !ownedDisplay.child
    || typeof context.stateDir !== 'string') throw new Error('Invalid owned X display');
  const stateDir = resolve(context.stateDir);
  const authorityPath = resolve(ownedDisplay.authority);
  const authorityRelative = relative(stateDir, authorityPath);
  if (!authorityRelative || authorityRelative === '..' || authorityRelative.startsWith(`..${sep}`) || isAbsolute(authorityRelative))
    throw new Error('Owned X display authority must be inside this RunContext state directory');
  const displayRecord = [...(context.processes?.values?.() ?? [])]
    .find(record => record.child === ownedDisplay.child);
  if (!displayRecord) throw new Error('Owned X display process does not belong to this RunContext');
  if (displayRecord.stopped || displayRecord.stopPromise || displayRecord.spawnError
    || ownedDisplay.child.exitCode !== null || ownedDisplay.child.signalCode !== null)
    throw new Error('Owned X display process must still be live');
}

/** Start real source Electron with an owned display, profile and dynamic CDP port. */
export async function startSourceDesktop(context, {
  label, profile, desktopProfile, servers, workspace, env = {},
  usePersonalStorageSelection = false, ownedDisplay,
  kcoderBin, rendererRoot, installedDirectory, installedIdentity, nativeWitness,
  sourceAppRoot, retireNativeScope = false, ownerLifetimeMs, observeOutput,
  startTimeoutMs,
}, { executable = requireExecutable, connect = endpoint => chromium.connectOverCDP(endpoint),
  platform = process.platform, noSandbox = process.env.KCODER_E2E_CHROMIUM_NO_SANDBOX === '1',
  requireSandbox = process.env.KCODER_E2E_REQUIRE_CHROMIUM_SANDBOX === '1',
  prepareWindows = prepareWindowsSourceDesktop, prepareInstalled = prepareInstalledDesktop,
  verifyWitness = verifyInstalledNativeWitness, inspectTargets = inspectStartupTargets,
  prepareStore = prepareWindowsDesktopStore, readWindowsAccount = readWindowsCurrentIdentity } = {}) {
  if (!['linux', 'win32'].includes(platform)) throw new Error('UNMET_PREREQUISITE: source desktop capture requires Linux Xvfb or an owned Windows desktop');
  if (ownedDisplay !== undefined) assertOwnedDisplay(context, ownedDisplay, platform);
  if (platform === 'linux' && noSandbox === requireSandbox) {
    throw new Error('UNMET_PREREQUISITE: Linux source Electron requires exactly one of KCODER_E2E_REQUIRE_CHROMIUM_SANDBOX=1 or KCODER_E2E_CHROMIUM_NO_SANDBOX=1');
  }
  if (platform === 'win32' && noSandbox) throw new Error('UNMET_PREREQUISITE: Windows source Electron requires the normal Chromium sandbox');
  if (platform === 'win32' && !process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN)
    throw new Error('UNMET_PREREQUISITE: explicit Windows process supervisor is required');
  if (sourceAppRoot !== undefined && (typeof sourceAppRoot !== 'string' || !isAbsolute(sourceAppRoot) || !kcoderBin))
    throw new Error('Relocated preview requires an absolute application directory and explicit Native binary');
  const sourceDirectory = sourceAppRoot === undefined ? appRoot : resolve(sourceAppRoot);
  if (typeof usePersonalStorageSelection !== 'boolean') throw new TypeError('usePersonalStorageSelection must be a boolean');
  if (usePersonalStorageSelection && Object.keys(env).some(name =>
    ['KCODER_CONFIG_DIR', 'KCODER_STUDIO_DESKTOP_USER_DATA_DIR'].includes(name.toUpperCase())))
    throw new Error('Personal storage selection cannot be combined with explicit storage directory overrides');
  if (desktopProfile !== undefined) {
    if (usePersonalStorageSelection || installedDirectory !== undefined)
      throw new Error('Explicit desktop profile cannot be combined with personal selection or an installed host');
    const inside = typeof desktopProfile === 'string' && isAbsolute(desktopProfile)
      ? relative(resolve(context.pathInState('')), desktopProfile) : null;
    if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
      throw new Error('Explicit desktop profile must be inside this RunContext state directory');
    desktopProfile = context.pathInState(inside);
  }
  let installed = null, witness = null;
  if (installedDirectory !== undefined) {
    if (platform !== 'win32') throw new Error('UNMET_PREREQUISITE: this installed host gate requires actual Windows');
    if (kcoderBin !== undefined || rendererRoot !== undefined || sourceAppRoot !== undefined || servers !== undefined)
      throw new Error('Installed host cannot use source Native, renderer or server-command overrides');
    for (const [name, value] of Object.entries(env)) {
      if (value && /^(?:KCODER_STUDIO_(?:KCODER_BIN|WEB_ROOT|GATEWAY.*|SERVERS.*|REMOTE.*|DESKTOP_PROFILE)|ELECTRON_RUN_AS_NODE)$/i.test(name))
        throw new Error('Installed host cannot override packaged runtime sources');
    }
    installed = await prepareInstalled(context, { label, directory: installedDirectory, expected: installedIdentity });
    if (nativeWitness) witness = await verifyWitness(context, installed, nativeWitness);
  } else if (nativeWitness) throw new Error('Native witness requires a verified installed package');
  const xvfb = platform === 'linux' && ownedDisplay === undefined ? await executable('/usr/bin/xvfb-run', 'Xvfb runner') : null;
  const electron = await executable(installed?.hostPath || process.env.KCODER_E2E_ELECTRON_BIN || resolve(appRoot, `node_modules/electron/dist/electron${platform === 'win32' ? '.exe' : ''}`), 'Electron');
  const binary = installed ? null : await executable(kcoderBin || resolve(repoRoot, `target/debug/kcoder${platform === 'win32' ? '.exe' : ''}`), 'KCoder');
  const electronArgs = [...(platform === 'linux' && noSandbox ? ['--no-sandbox'] : []),
    // Avoid depending on an interactive GPU surface in the private test desktop.
    ...(platform === 'win32' ? ['--disable-gpu'] : []),
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--inspect=127.0.0.1:0', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    ...(installed ? [] : [resolve(sourceDirectory, 'desktop/main.mjs')]),
  ];
  const windowsTemporary = platform === 'win32' ? windowsDesktopTemporaryDirectory(context, label) : null;
  const account = platform === 'win32' ? await readWindowsAccount() : null;
  const hostEnv = context.isolatedEnvironment({
    ...env, ...(account ? { HOME: account.userProfile, USERPROFILE: account.userProfile,
      APPDATA: account.appData, LOCALAPPDATA: account.localAppData } : {
      HOME: context.pathInState('home'), USERPROFILE: context.pathInState('home'),
    }), ELECTRON_RUN_AS_NODE: '',
    ...(!usePersonalStorageSelection ? { KCODER_CONFIG_DIR: profile } : {}),
    KCODER_STUDIO_SERVERS_FILE: servers,
    KCODER_STUDIO_WORKSPACE: workspace,
    ...(!usePersonalStorageSelection ? { KCODER_STUDIO_DESKTOP_USER_DATA_DIR: desktopProfile ?? context.pathInState(`${label}-profile`) } : {}),
    ...(installed ? (witness ? { KCODER_STUDIO_KCODER_BIN: witness.path } : {}) : {
      KCODER_STUDIO_KCODER_BIN: binary,
      KCODER_STUDIO_WEB_ROOT: rendererRoot || process.env.KCODER_E2E_RENDERER_ROOT || resolve(sourceDirectory, 'renderer/dist'),
      KCODER_STUDIO_TEST_WINDOWS_MENU: '1',
    }),
    ...(platform === 'win32' ? {
      TEMP: windowsTemporary, TMP: windowsTemporary, TMPDIR: windowsTemporary,
    } : {}),
    ...(ownedDisplay ? { DISPLAY: ownedDisplay.display, XAUTHORITY: ownedDisplay.authority } : {}),
  });
  const hostCwd = installed?.root || sourceDirectory;
  if (platform === 'win32' && !usePersonalStorageSelection && desktopProfile === undefined) hostEnv.KCODER_STUDIO_DESKTOP_USER_DATA_DIR =
    await prepareStore(context, hostEnv.KCODER_STUDIO_DESKTOP_USER_DATA_DIR);
  const windows = platform === 'win32'
    ? await prepareWindows(context, { label, ownerLifetimeMs, nativeScope: retireNativeScope ? { profile, workspace, binary: installed?.nativePath ?? binary } : undefined, electron, args: electronArgs, cwd: hostCwd, env: hostEnv, executable }) : null;
  if (ownedDisplay !== undefined) assertOwnedDisplay(context, ownedDisplay, platform);
  const child = windows
    ? context.spawnOwned(label, windows.command, windows.args, windows.options)
    : ownedDisplay
      ? context.spawnOwned(label, electron, electronArgs, { cwd: hostCwd, env: hostEnv })
      : context.spawnOwned(label, xvfb, ['-a', '-s', '-screen 0 1600x1100x24 -nolisten tcp', electron, ...electronArgs], { cwd: hostCwd, env: hostEnv });
  let stopHostPromise;
  const stopHost = () => stopHostPromise ??= Promise.resolve().then(() => windows ? windows.close(child) : context.stopOwned(label));
  const phasedWindows = windows && ['releaseDesktop', 'retireNative', 'finish'].every(name => typeof windows[name] === 'function');
  const releaseDesktop = () => phasedWindows ? windows.releaseDesktop(child) : stopHost();
  let browser, browserClosePromise, disconnectPromise, stopPromise;
  const closeBrowser = () => browser
    ? browserClosePromise ??= Promise.resolve().then(() => browser.close())
    : Promise.resolve();
  if (phasedWindows) {
    // LIFO: the CDP transport can stay open until Native releases inherited pipes.
    // Register it first so its own cleanup budget starts after the Job finishes.
    context.addCleanup(`disconnect ${label} CDP`, closeBrowser);
    // Keep the existing per-callback cleanup budget. GUI handles, escaped Native
    // owners and inherited Job pipes are separate ordered resources.
    context.addCleanup(`finish ${label} Windows Job`, () => windows.finish());
    context.addCleanup(`retire ${label} Native scope`, () => windows.retireNative());
    if (typeof windows.retireNativeTasks === 'function')
      context.addCleanup(`retire ${label} Native carrier`, () => windows.retireNativeTasks());
    context.addCleanup(`release ${label} private Windows desktop`, releaseDesktop);
  } else if (windows) context.addCleanup(`release ${label} private Windows desktop`, stopHost);
  let output = '';
  const collect = bytes => { output = `${output}${bytes}`.slice(-16000); observeOutput?.(bytes); };
  child.stdout.on('data', collect); child.stderr.on('data', collect);
  const endpoint = await waitFor(() => {
    if (child.exitCode != null || child.signalCode != null) throw new Error('Owned source desktop exited before CDP readiness');
    return output.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:[^\s]+)/)?.[1];
  }, startTimeoutMs ?? 30000, 'source desktop CDP', 100, context.abortSignal);
  context.registerPort(`${label}-cdp`, Number(new URL(endpoint).port));
  browser = await connect(endpoint);
  const closeAfterOwner = async endOwner => {
    const failures = [];
    // CDP is an observer of this host. End its actual owner before detaching it.
    try { await endOwner(); }
    catch (error) { failures.push(error); }
    finally {
      try { await closeBrowser(); }
      catch (error) { failures.push(error); }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, `Owned host and CDP cleanup failed: ${label}`);
  };
  const disconnect = () => disconnectPromise ??= closeAfterOwner(releaseDesktop);
  const stop = () => stopPromise ??= (phasedWindows ? closeAfterOwner(stopHost) : disconnect());
  if (!phasedWindows) context.addCleanup(`disconnect ${label} CDP`, disconnect);
  let hostReceipt = null, page;
  try {
    page = await waitFor(() => {
      if (output.includes('Error: KCoder Studio gateway exited before startup (code='))
        throw new Error('Owned source Desktop Gateway startup failed; see its retained log');
      return browser.contexts().flatMap(item => item.pages())
        .find(item => item.url().startsWith('http://127.0.0.1:'));
    }, startTimeoutMs ?? (windows ? 60000 : 30000), 'source desktop page', 100, context.abortSignal);
    if (windows) await page.waitForLoadState('domcontentloaded', { timeout: 60000 });
    hostReceipt = windows ? await windows.ready(child) : null;
  }
  catch (error) {
    if (windows && /store_busy/.test(output)) {
      try {
        await context.writeArtifactJson(`${label}-store-lock-observation.json`,
          await observeWindowsStoreLock(context, hostEnv.KCODER_STUDIO_DESKTOP_USER_DATA_DIR));
      } catch {
        await context.writeArtifactJson(`${label}-store-lock-observation.json`, { unavailable: true });
      }
    }
    // Passive target metadata helps explain hidden-window startup failures;
    // it never substitutes for the required visible Win32 window receipt.
    try { await context.writeArtifactJson(`${label}-startup-targets.json`, {
      targets: await inspectTargets(endpoint), pages: await inspectStartupPages(browser),
    }); }
    catch { await context.writeArtifactJson(`${label}-startup-targets.json`, { unavailable: true }); }
    throw error;
  }
  return { child, page, browser, hostReceipt, installedIdentity: installed, nativeWitness: witness,
    observeNativeIdle: windows?.observeNativeIdle, output: () => output, stop };
}
