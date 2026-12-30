import { createWindowResponsiveness } from './window-responsiveness.mjs';
import { createWorkspaceOpenController, parseWorkspaceOpenRequest } from './workspace-open-controller.mjs';
import { createFileOpenController, parseFileOpenRequests } from './file-open-controller.mjs';
import { readLocalFile, saveLocalFile } from './file-open-native.mjs';
import { ensureFileOpenCandidates } from './windows-file-associations.mjs';
import { encodeOpenArguments, readOpenArguments } from './open-arguments.mjs';
import { createDesktopSessionRenewal } from './session-renewal.mjs';
import { createDesktopGatewayOwner } from './gateway-owner.mjs';
import { refreshGatewayWindows, restoreGatewayLoginPages } from './window-recovery.mjs';
import { preparePackagedStartupResources } from './packaged-resource-startup.mjs';
import { createResourcePreparationOwner } from './resource-preparation-owner.mjs';
import { createStartupWindow, ownedDesktopWindowObservation, presentWorkbench, runDesktopStartup, startOwnedGateway } from './startup-window.mjs';
import { app, clipboard, nativeImage, BrowserWindow, WebContentsView, dialog, ipcMain, Menu, Tray, net, session, shell, powerMonitor, Notification } from "electron";
import { registerWindowsImagePaste } from './windows-image-paste.mjs';
import { registerWorkspaceBrowser } from "./workspace-browser.mjs";
import { registerDownloads } from "./download-controller.mjs";
import { registerGroupAttention } from "./group-attention-controller.mjs";
import { registerFeedbackDiagnostics } from './feedback-controller.mjs';
import { packagedStudioUpdateRepository } from './studio-update-config.mjs';
import { registerStudioUpdate } from './studio-update-controller.mjs';
import { createDesktopTray } from "./tray-controller.mjs";
import { desktopIconPaths, registerTaskbarIcon } from "./desktop-icons.mjs";
import { applicationMenuTemplate } from "./application-menu.mjs";
import { openAdditionalWindow, sendDesktopMenuCommand } from "./additional-window.mjs";
import { registerDesktopMenu } from "./desktop-menu-controller.mjs";
import { registerDirectoryDialog } from "./directory-dialog-controller.mjs";
import { fileURLToPath } from "node:url";
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createBackgroundQuitCommand, choosePreviousGateway } from './independent-gateway-dialog.mjs';
import { startGateway } from "./gateway-process.mjs";
import { showGatewayStorageRecovery, stopAfterStorageFailure } from './gateway-startup-failure.mjs';
import { createDesktopGatewayConfig } from "./gateway-env.mjs";
import { enableWindowsWorkbenchAccessibility, prepareWindowsProfileStartup, retryWindowsGatewayStorageStartup } from './windows-profile-startup.mjs';
import { configureDesktopStorage } from './storage-startup.mjs';
import { applyStorageInstallation, chooseStorageFirstLaunch, configureStorageFirstLaunchDialog, parseStorageInstallationArguments,
  runStorageFirstLaunch, shouldOfferStorageFirstLaunch, storagePreparationExitCode, STORAGE_FIRST_LAUNCH_REPLY } from './storage-installation.mjs';
import { prepareWindowsInstallMobileLedger } from './windows-install-mobile-ledger.mjs';
import { DESKTOP_BROWSER_PARTITION, prepareBrowserCache } from './storage-browser-cache.mjs';
import { registerStorageLocations } from './storage-locations-controller.mjs';
import { createStorageOperationClient } from '../src/storage-operation-client.mjs';
import { defaultStorageLocation, loadStorageContext, STORAGE_STARTUP_ENV } from '../src/storage-paths.mjs';
import { readWindowsCurrentIdentity } from '../src/windows-current-identity.mjs';
import { sourceAppServerBinary } from '../src/source-app-server-binary.js';
import { persistDesktopPort, resolveDesktopPort } from "./desktop-port.mjs";
import { packagedRuntimePaths } from "./packaged-paths.mjs";
import { registerMicrophoneAccess } from "./microphone-access.mjs";
import { allowRendererPermission, attachTrustedNavigation, isTrustedGatewayUrl } from "./security-policy.mjs";
import { configureWidgetProcessIsolation, createNativeWidgetIsolationController } from "./widget-isolation/controller.mjs";
import { createDesktopLocalModels } from './local-models/index.mjs';
import { createHttpClient, electronNetTransport } from './local-models/http-client.mjs';

configureWidgetProcessIsolation(app);
// A Windows graphics driver restart must not interrupt the workbench's first frame.
if (process.platform === 'win32') app.disableHardwareAcceleration();

let gateway = null;
let mainWindow = null;
let startupWindow = null;
const startupAbort = new AbortController();
const resourcePreparation = createResourcePreparationOwner();
let stopping = null;
let quitting = false;
let relaunchAfterStop = false;
const gatewayOwner = createDesktopGatewayOwner({ start: startGateway, signal: startupAbort.signal, isQuitting: () => quitting });
let desktopTray = null;
const desktopPartition = DESKTOP_BROWSER_PARTITION;
let browserCache = null;
let packagedResourcesReady = null;
let packagedMetadata = null;
let fileAssociationTask = Promise.resolve();
const additionalWindows = new Set();
let primaryHiddenForOtherWindows = false;
let stopSessionRenewal = () => {};
let stopBrowser = () => {};
let stopDownloads = () => {};
let microphoneAccess = null;
let stopGroupAttention = () => {};
const observeStartup = stage => {
  if (process.env.KCODER_E2E_AUTH_OBSERVE === '1') {
    console.log('KCODER_STARTUP_OBSERVE ' + JSON.stringify({ stage, at: Date.now() }));
  }
};
let stopFeedback = () => {};
let stopImagePaste = () => {};
let stopStudioUpdate = async () => {};
let widgetIsolation = null;
let localModels = null;
let responsiveness = null;
let workspaceOpen = null;
let fileOpen = null;
let fileOpenGateway = null;
const pendingWorkspaceRequests = [];
function desktopLaunchArguments() {
  // AppImage children run the Electron binary directly, without the AppRun launcher.
  // Preserve only switches already selected for the parent on this host.
  if (app.isPackaged && process.platform !== 'linux') return [];
  return [
    ...(app.commandLine.hasSwitch('no-sandbox') ? ['--no-sandbox'] : []),
    ...(app.commandLine.hasSwitch('disable-setuid-sandbox') ? ['--disable-setuid-sandbox'] : []),
    ...(app.isPackaged ? [] : [fileURLToPath(import.meta.url)]),
  ];
}
function localStorageClient(selected, env = process.env, program) {
  return createStorageOperationClient({
    program: program ?? (app.isPackaged ? packagedRuntimePaths(process.resourcesPath).kcoder
      : env.KCODER_STUDIO_KCODER_BIN || sourceAppServerBinary(join(dirname(fileURLToPath(import.meta.url)), '../../..'), env)),
    env: selected ? { ...env, [STORAGE_STARTUP_ENV]: JSON.stringify(selected.context) } : env,
    cwd: selected?.context.home ?? app.getPath('home'),
    ownerRuntime: { program: process.execPath, applicationRoot: app.isPackaged
      ? join(process.resourcesPath, 'gateway') : fileURLToPath(new URL('../', import.meta.url)), runAsNode: true },
    relaunch: { program: process.execPath, args: desktopLaunchArguments(), cwd: selected?.context.home ?? app.getPath('home') },
  });
}
async function initialStorageDefaults(initial) {
  const home = initial.context.home;
  const platformCache = process.platform === 'win32' ? (await readWindowsCurrentIdentity()).localAppData
    : process.platform === 'darwin' ? join(home, 'Library', 'Caches') : process.env.XDG_CACHE_HOME || join(home, '.cache');
  return { ...initial, paths: { ...initial.paths, ...defaultStorageLocation({ home, platformCache }) } };
}
async function confirmStorageInstallation(plan) {
  await app.whenReady();
  const chinese = app.getLocale().toLowerCase().startsWith('zh');
  const components = (plan.components ?? []).map(component => `${component.source}\n→ ${component.destination}`);
  const bytes = (plan.components ?? []).reduce((sum, component) => sum + component.estimatedBytes, 0);
  const answer = await dialog.showMessageBox({ type: 'warning', defaultId: 0, cancelId: 0,
    message: chinese ? '迁移 KCoder 配置与数据？' : 'Move KCoder configuration and data?',
    detail: (chinese ? '请先退出当前实例及使用这些目录的 CLI。原数据会保留，临时与缓存无需复制。' : 'Close Studio and CLI writers using these folders first. Original data will be kept; temporary files and cache are not copied.')
      + `\n\n${plan.from.dataRoot}\n→ ${plan.target.dataRoot}\n\n${plan.from.cacheRoot}\n→ ${plan.target.cacheRoot}`
      + (components.length ? `\n\n${chinese ? '复制范围（保守估算）' : 'Copy scope (conservative estimate)'} (${bytes} bytes):\n${components.join('\n\n')}` : ''),
    buttons: chinese ? ['取消', '迁移'] : ['Cancel', 'Move'] });
  return answer.response === 1;
}
function acceptWorkspaceArguments(argv, cwd) {
  try {
    const request = parseWorkspaceOpenRequest(argv, cwd);
    if (!request) return;
    if (workspaceOpen) workspaceOpen.enqueue(request);
    else {
      if (pendingWorkspaceRequests.length >= 64) throw new Error('Too many pending workspace-open requests');
      pendingWorkspaceRequests.push(request);
    }
  } catch (error) {
    dialog.showErrorBox('KCoder Studio', error.message);
  }
}

function acceptOpenArguments(argv, cwd) {
  acceptWorkspaceArguments(argv, cwd);
  const chinese = app.getLocale().toLowerCase().startsWith('zh');
  try {
    const requests = parseFileOpenRequests(argv, process.platform, { allowBare: app.isPackaged });
    if (fileOpen?.enqueue(requests)) {
      dialog.showErrorBox('KCoder Studio', chinese
        ? '等待打开的文件过多。请稍后重新打开剩余文件。'
        : 'Too many files are waiting to open. Open the remaining files again later.');
    }
  } catch {
    dialog.showErrorBox('KCoder Studio', chinese ? '打开文件参数无效。' : 'Invalid file-open arguments.');
  }
}

function reportPendingFileOpen() {
  if (!fileOpen?.pendingCount || process.env.KCODER_STUDIO_DESKTOP_SMOKE_MS) return;
  const chinese = app.getLocale().toLowerCase().startsWith('zh');
  dialog.showErrorBox('KCoder Studio', chinese
    ? '仍有文件未打开。请在 Studio 启动后重新打开。'
    : 'Some files did not open. Open them again after Studio starts.');
}

function stopGateway() {
  startupAbort.abort();
  widgetIsolation?.dispose();
  widgetIsolation = null;
  stopSessionRenewal();
  stopBrowser();
  stopDownloads();
  microphoneAccess?.dispose();
  stopGroupAttention();
  stopImagePaste();
  if (stopping) return stopping;
  stopping = (async () => {
    const preparation = resourcePreparation.stop();
    // Local models own llama-server processes and their proxy: stop them before the Gateway.
    const local = await (localModels?.dispose() ?? { confirmed: true });
    if (!local.confirmed) console.error('DESKTOP_LOCAL_MODELS_STOP_UNCONFIRMED');
    const results = await Promise.allSettled([preparation, gatewayOwner.stop()]);
    const confirmed = results.every(result => result.status === 'fulfilled' && result.value !== false);
    if (!confirmed) console.error('DESKTOP_GATEWAY_STOP_UNCONFIRMED');
    return confirmed && local.confirmed;
  })();
  gateway = null;
  return stopping;
}

function requestQuit(exitCode = 0) {
  if (quitting) return;
  quitting = true;
  stopFeedback();
  responsiveness?.dispose();
  workspaceOpen?.dispose();
  reportPendingFileOpen();
  fileOpen?.dispose();
  startupWindow?.dispose();
  startupWindow = null;
  desktopTray?.dispose();
  void Promise.all([stopGateway(), stopStudioUpdate(), fileAssociationTask]).then(([confirmed]) => {
    if (confirmed && relaunchAfterStop) app.relaunch();
    app.exit(confirmed ? exitCode : 1);
  }, () => {
    console.error('DESKTOP_GATEWAY_STOP_UNCONFIRMED'); app.exit(1);
  });
}

function createPrimaryWindow({ customMenu, localModelsEnabled, studioUpdateRepository }) {
  const window = new BrowserWindow({
    icon: desktopIconPaths().window, width: 1440, height: 900, minWidth: 960, minHeight: 640,
    show: false, backgroundColor: '#f9fcff', title: 'KCoder Studio',
    ...(customMenu ? { titleBarStyle: 'hidden', titleBarOverlay: { color: '#ffffff', symbolColor: '#1a1c1f', height: 40 } } : {}),
    webPreferences: {
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
      partition: desktopPartition, preload: fileURLToPath(new URL('./menu-preload.cjs', import.meta.url)),
      additionalArguments: ['--kcoder-workspace-browser', '--kcoder-local-microphone', '--kcoder-group-attention', '--kcoder-local-workspace-open', '--kcoder-local-file-open', '--kcoder-local-directory-picker', '--kcoder-local-storage-locations',
        ...(process.platform === 'win32' ? ['--kcoder-local-file-preview', '--kcoder-windows-png-paste'] : []),
        ...(localModelsEnabled ? ['--kcoder-local-models'] : []), ...(customMenu ? ['--kcoder-custom-menu'] : []),
        ...(studioUpdateRepository ? ['--kcoder-app-update'] : [])],
    },
  });
  window.on('closed', () => { if (mainWindow === window) mainWindow = null; });
  return window;
}

async function prepareMainWindow({ customMenu, localModelsEnabled, studioUpdateRepository }) {
  observeStartup('main_start');
  const cancelled = () => quitting || startupAbort.signal.aborted;
  const desktopGatewayConfig = await createDesktopGatewayConfig(desktopStorage.env);
  observeStartup('gateway_config_ready');
  if (cancelled()) return;
  const gatewayEnv = { ...desktopGatewayConfig.env };
  for (const name of Object.keys(gatewayEnv)) {
    if (["KCODER_NATIVE_OFFICE_BINDING_V1","KCODER_NATIVE_CONNECTIVITY_BINDING_V1","KCODER_NATIVE_COMPONENT_IMAGE_BINDING_V1"].includes(name.toUpperCase())) delete gatewayEnv[name];
  }
  let connectivityPrivateEnvironment;
  let componentImagePrivateEnvironment;
  let bundledRelayUrl;
  gatewayEnv.KCODER_STUDIO_DESKTOP_HOST = "1";
  if (app.isPackaged) gatewayEnv.KCODER_STUDIO_DEPLOYMENT_MODE = 'release';
  // Match the repository's source-tree CLI launchers: development builds retain bundled
  // provider profiles while user/project profiles override same-name entries. Packaged builds
  // continue to honor the strict provider_profiles ownership rule.
  if (!app.isPackaged) gatewayEnv.KCODER_INCLUDE_BUNDLED_PROFILES ||= "1";
  const userDataDir = app.getPath("userData");
  const automaticPort = !gatewayEnv.KCODER_STUDIO_DESKTOP_PORT?.trim();
  const portReady = resolveDesktopPort({
    userDataDir, deferPersistence: true,
    configuredPort: gatewayEnv.KCODER_STUDIO_DESKTOP_PORT,
  }).then(port => {
    observeStartup('port_ready');
    return port;
  });
  const [desktopPort, resources] = await Promise.all([portReady, packagedResourcesReady]);
  if (cancelled() || (app.isPackaged && !resources)) return;
  let gatewayScript;
  let gatewayCwd;
  if (app.isPackaged) {
    const runtimePaths = packagedRuntimePaths(process.resourcesPath);
    gatewayScript = join(process.resourcesPath, "gateway", resources.gatewayModuleArchiveSha256 ? "gateway-bootstrap.mjs" : "dev-server.mjs");
    gatewayCwd = process.resourcesPath;
    gatewayEnv.KCODER_STUDIO_WEB_ROOT ||= join(process.resourcesPath, "renderer-dist");
    gatewayEnv.KCODER_STUDIO_KCODER_BIN ||= runtimePaths.kcoder;
    if (process.platform === "win32") {
      gatewayEnv.KCODER_STUDIO_PACKAGED_WINDOWS_BIN = runtimePaths.kcoder;
      gatewayEnv.KCODER_E2E_PROCESS_SUPERVISOR_BIN ||= runtimePaths.supervisor;
    }
    gatewayEnv.KCODER_STUDIO_WORKSPACE ||= app.getPath("home");
    bundledRelayUrl = resources.relayPublicUrl;
    connectivityPrivateEnvironment = resources.channel;
    componentImagePrivateEnvironment = resources.component;
  }
  if (localModelsEnabled) localModels ??= createDesktopLocalModels({ app, net, session, dialog, shell, powerMonitor, ipcMain, desktopStorage,
    kcoderBin: gatewayEnv.KCODER_STUDIO_KCODER_BIN || sourceAppServerBinary(join(dirname(fileURLToPath(import.meta.url)), '../../..'), gatewayEnv),
    supervisorBin: app.isPackaged ? (process.platform === 'win32' ? packagedRuntimePaths(process.resourcesPath).supervisor : null)
      : process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN || null,
    allowUnsupervisedForDevelopment: !app.isPackaged, log: entry => console.warn('[local-models]', JSON.stringify(entry)) });
  const gatewayOptions = {
    env: gatewayEnv,
    // Recovery may have deliberately removed an unusable legacy catalog.
    inheritParentEnv: false,
    privateEnvironment: { ...connectivityPrivateEnvironment, ...componentImagePrivateEnvironment },
    // Source and packaged Windows gateways both verify the selected Native image before inspecting trust.
    workspaceTrust: process.platform === 'win32',
    moduleArchiveSha256: resources?.gatewayModuleArchiveSha256,
    token: desktopGatewayConfig.token,
    authRevision: desktopGatewayConfig.authRevision,
    gatewayScript,
    cwd: gatewayCwd,
    port: desktopPort,
    ownedShutdown: true,
    independent: ['linux', 'win32', 'darwin'].includes(process.platform) ? {
      // An older private grant can still be revoked after the pilot is disabled.
      // AppImage mount points can disappear with their launcher.
      available: !app.isPackaged || (process.platform === 'linux' && !process.env.APPIMAGE),
      decide: status => choosePreviousGateway({ dialog, locale: app.getLocale(), status }),
    } : undefined,
    stopGraceMs: 25_000,
    onStdout: (chunk) => process.stdout.write(`[gateway] ${chunk}`),
    onStderr: (chunk) => process.stderr.write(`[gateway] ${chunk}`),
  };
  Object.assign(gatewayEnv, {
    KCODER_STUDIO_RELAY_CONFIG_DIR: desktopStorage.paths.gatewayRoot,
    KCODER_STUDIO_DESKTOP_RELAY_CONFIG_FILE: process.env.KCODER_STUDIO_DESKTOP_RELAY_CONFIG_FILE,
    KCODER_STUDIO_DESKTOP_RELAY_REGISTRATION_KEY: process.env.KCODER_STUDIO_DESKTOP_RELAY_REGISTRATION_KEY ?? process.env.KCODER_RELAY_REGISTRATION_KEY,
    ...(app.isPackaged ? { KCODER_STUDIO_RELAY_RESOURCES_PATH: process.resourcesPath } : {}),
    KCODER_STUDIO_RELAY_DEFAULT_URL: process.env.KCODER_STUDIO_DESKTOP_RELAY_URL ?? process.env.KCODER_RELAY_PUBLIC_URL ?? gatewayEnv.KCODER_STUDIO_RELAY_DEFAULT_URL ?? bundledRelayUrl ?? '',
  });
  let gatewayOrigin = null;
  const desktopSession = session.fromPartition(desktopPartition);
  if (browserCache) desktopSession.setCodeCachePath(browserCache.codeCachePath);
  let expectedWebContentsId = null;
  const restartTimes = [];
  const restoreLoginPages = () => restoreGatewayLoginPages({ windows: [mainWindow, ...additionalWindows], origin: gatewayOrigin });
  const sessionRenewal = createDesktopSessionRenewal({
    observe: process.env.KCODER_E2E_AUTH_OBSERVE === '1'
      ? value => console.log('KCODER_AUTH_OBSERVE ' + JSON.stringify(value)) : undefined,
    getGateway: () => gateway,
    canRun: () => !quitting,
    installSession: instance => installGatewaySession(instance),
    recoverLoginPages: restoreLoginPages,
    warn: message => console.warn(message),
  });
  const renewDesktopSession = sessionRenewal.renew;
  const onResume = () => { void renewDesktopSession(); };
  powerMonitor.on('resume', onResume);
  stopSessionRenewal = () => {
    sessionRenewal.stop();
    powerMonitor.removeListener('resume', onResume);
  };
  responsiveness?.dispose();
  responsiveness = createWindowResponsiveness({ dialog, powerMonitor, locale: app.getLocale(),
    getGatewayOrigin: () => gatewayOrigin ?? '', isQuitting: () => quitting,
    warn: message => console.warn(message) });
  const bindLoginRecovery = window => {
    if (!window || window.isDestroyed() || quitting) return window;
    responsiveness.attach(window);
    window.webContents.on('did-navigate', (_event, value) => {
      const url = new URL(value);
      if (url.origin === gatewayOrigin && url.pathname === '/login') void renewDesktopSession();
    });
    window.on('focus', onResume);
    if (new URL(window.webContents.getURL() || 'about:blank').pathname === '/login') onResume();
    return window;
  };
  const installGatewaySession = async (instance) => {
    gatewayOrigin = new URL(instance.baseUrl).origin;
    await desktopSession.cookies.set({
      url: instance.baseUrl,
      name: "kcoder_studio_session",
      value: instance.cookieValue,
      httpOnly: true,
      sameSite: "strict",
      path: "/",
    });
    fileOpen?.changed();
  };
  const monitorGateway = (instance) => {
    return instance.exit.then(async ({ code, signal }) => {
      if (quitting || gateway !== instance) return;
      const previousOrigin = gatewayOrigin;
      gateway = null;
      if (instance.reattached) throw new Error(app.getLocale().startsWith('zh')
        ? '原 Gateway 的连接已断开。请重新打开 Studio 核对原宿主。'
        : 'Original Gateway disconnected. Reopen Studio to reconcile the host.');
      const now = Date.now();
      restartTimes.push(now);
      while (restartTimes.length && now - restartTimes[0] > 60_000) restartTimes.shift();
      if (restartTimes.length > 3) {
        throw new Error(`KCoder Studio gateway repeatedly exited (code=${String(code)}, signal=${String(signal)})`);
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
      const replacement = await gatewayOwner.start(gatewayOptions);
      if (!replacement) return;
      if (quitting || !mainWindow) {
        await replacement.stop();
        return;
      }
      gateway = replacement;
      await installGatewaySession(replacement);
      sessionRenewal.installed(replacement);
      void monitorGateway(replacement);
      // A same-origin restart has already installed a fresh HttpOnly session.
      // Retain the WebView's unsent drafts and refresh the existing runtime;
      // navigating would discard in-memory composer state for no identity gain.
      void refreshGatewayWindows({ windows: [mainWindow, ...additionalWindows], previousOrigin,
        baseUrl: replacement.baseUrl, warn: message => console.warn(message) });
      console.warn(`KCoder Studio gateway restarted after code=${String(code)} signal=${String(signal)}`);
    }).catch(async (error) => {
      if (quitting) return;
      console.error("KCoder Studio gateway recovery failed", error);
      if (!process.env.KCODER_STUDIO_DESKTOP_SMOKE_MS) {
        try {
          const recovered = await retryWindowsGatewayStorageStartup({ error, dialog,
            locale: app.getLocale(), signal: startupAbort.signal,
            restart: async () => { if (!quitting) relaunchAfterStop = true; } });
          if (recovered) { requestQuit(0); return; }
        } catch {
          console.warn('WINDOWS_STARTUP_RECOVERY_UNCONFIRMED');
        }
        const recovered = await showGatewayStorageRecovery({ error, dialog, shell, locale: app.getLocale(),
          dataDirectory: desktopStorage.paths.gatewayRoot }).catch(() => false);
        if (!recovered) dialog.showErrorBox("KCoder Studio 网关恢复失败", error instanceof Error ? error.message : String(error));
      }
      requestQuit(1);
    });
  };
  if (cancelled()) return;
  observeStartup('gateway_starting');
  const initialGateway = await startOwnedGateway({
    start: () => gatewayOwner.start({ ...gatewayOptions, allowPortFallback: automaticPort }),
    isQuitting: cancelled,
  });
  if (cancelled()) return;
  if (!initialGateway) { requestQuit(0); return; }
  gateway = initialGateway;
  if (automaticPort) {
    // Keep the authenticated origin stable on recovery while drafts are live.
    gatewayOptions.port = Number(new URL(initialGateway.baseUrl).port);
    await persistDesktopPort(userDataDir, gatewayOptions.port);
    if (cancelled()) return;
  }
  observeStartup('gateway_ready');
  await installGatewaySession(initialGateway);
  observeStartup('session_ready');
  sessionRenewal.installed(initialGateway);
  if (cancelled()) return;
  microphoneAccess?.dispose();
  const microphone = registerMicrophoneAccess({
    ipcMain, userDataDir, getOrigin: () => gatewayOrigin,
    getWindow: contents => [mainWindow, ...additionalWindows].find(win =>
      win && !win.isDestroyed() && win.webContents === contents),
    confirm: async window => {
      const zh = app.getLocale().toLowerCase().startsWith('zh');
      const answer = await dialog.showMessageBox(window, {
        type: 'question', defaultId: 0, cancelId: 0,
        buttons: zh ? ['取消', '允许并记住', '仅允许本次'] : ['Cancel', 'Allow and remember', 'Allow once'],
        message: zh ? '允许 KCoder Studio 使用麦克风？' : 'Allow KCoder Studio to use your microphone?',
        detail: zh ? '语音会发送至已选的语音识别服务。可在「设置 → 通用 → 语音与对话」撤销记住的授权。'
          : 'Speech goes to your selected recognition service. Revoke saved access in Settings → General → Voice and conversation.',
      });
      return answer.response === 1 ? 'remember' : answer.response === 2 ? 'once' : 'denied';
    },
  });
  microphoneAccess = microphone;
  desktopSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    if (permission === 'media') {
      void microphone.request(webContents, details).then(callback, () => callback(false));
      return;
    }
    callback(allowRendererPermission({
      permission,
      requestingUrl: details.requestingUrl,
      gatewayOrigin: gatewayOrigin ?? "",
      webContentsId: webContents.id,
      expectedWebContentsId: [...additionalWindows].some(window => !window.isDestroyed() && window.webContents.id === webContents.id) ? webContents.id : expectedWebContentsId,
    }));
  });
  desktopSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    return allowRendererPermission({
      permission,
      requestingUrl: details.requestingUrl || requestingOrigin,
      gatewayOrigin: gatewayOrigin ?? "",
      webContentsId: webContents?.id,
      expectedWebContentsId: [...additionalWindows].some(window => !window.isDestroyed() && window.webContents.id === webContents?.id) ? webContents.id : expectedWebContentsId,
    });
  });
  stopBrowser();
  stopBrowser = registerWorkspaceBrowser({ window: mainWindow, ipcMain, session, WebContentsView, Menu, clipboard,
    locale: app.getLocale(), getOrigin: () => gatewayOrigin ?? '' });
  stopDownloads();
  stopDownloads = registerDownloads({ session: desktopSession, ipcMain,
    getWindow: contents => [mainWindow, ...additionalWindows].find(window => window && !window.isDestroyed() && window.webContents === contents),
    getGatewayOrigin: () => gatewayOrigin ?? "", downloadsDirectory: app.getPath("downloads"),
  });
  stopGroupAttention();
  stopGroupAttention = registerGroupAttention({ ipcMain, Notification,
    getWindow: contents => [mainWindow, ...additionalWindows].find(window => window && !window.isDestroyed() && window.webContents === contents),
    getGatewayOrigin: () => gatewayOrigin ?? '',
  });
  stopFeedback();
  stopImagePaste();
  if (process.platform === 'win32') stopImagePaste = registerWindowsImagePaste({
    ipcMain, clipboard,
    getWindow: contents => [mainWindow, ...additionalWindows].find(window =>
      window && !window.isDestroyed() && window.webContents === contents),
    getGatewayOrigin: () => gatewayOrigin ?? '',
  });
  stopFeedback = registerFeedbackDiagnostics({ ipcMain,
    getWindow: contents => [mainWindow, ...additionalWindows].find(window => window && !window.isDestroyed() && window.webContents === contents),
    getGatewayOrigin: () => gatewayOrigin ?? '', getVersion: () => app.getVersion(),
    getRuntimeLogs: () => gateway?.getRecentLogs() ?? null,
  });
  if (studioUpdateRepository) {
    const updateSession = session.fromPartition('kcoder-studio-update', { cache: false });
    stopStudioUpdate = registerStudioUpdate({ ipcMain,
      getWindow: contents => [mainWindow, ...additionalWindows].find(window => window && !window.isDestroyed() && window.webContents === contents),
      getGatewayOrigin: () => gatewayOrigin ?? '', repository: studioUpdateRepository,
      currentVersion: app.getVersion(), currentExecutable: app.getPath('exe'), tempDirectory: app.getPath('temp'),
      http: createHttpClient({ transport: electronNetTransport({ net, session: updateSession }) }),
      language: () => app.getLocale().toLowerCase().startsWith('zh') ? 'zh' : 'en',
      confirm: async (window, signal) => {
        const chinese = app.getLocale().toLowerCase().startsWith('zh');
        const answer = await dialog.showMessageBox(window, { type: 'question', defaultId: 0, cancelId: 0, signal,
          message: chinese ? '退出 Studio 并安装更新？' : 'Quit Studio and install the update?',
          detail: chinese ? '请先保存工作。所有 Studio 窗口关闭后，Windows 将打开安装向导。'
            : 'Save your work first. The Windows installer will open after all Studio windows close.',
          buttons: chinese ? ['取消', '退出并更新'] : ['Cancel', 'Quit and update'] });
        return answer.response === 1;
      },
      quit: () => requestQuit(0),
    });
  }
  widgetIsolation?.dispose();
  widgetIsolation = createNativeWidgetIsolationController({ app, ipcMain,
    getWindow: contents => [mainWindow, ...additionalWindows].find(window => window && !window.isDestroyed() && window.webContents === contents),
    getGatewayOrigin: () => gatewayOrigin ?? '', verifiedPlatforms: ['win32'],
  });
  expectedWebContentsId = mainWindow.webContents.id;
  const directoryOptions = {
    getGatewayOrigin: () => gatewayOrigin ?? '',
    getHomeDirectory: () => app.getPath('home'),
    workspaceTrust: (...args) => gateway?.workspaceTrust?.(...args),
    getServers: async () => {
      if (!gatewayOrigin) throw new Error('Local Gateway is unavailable');
      const response = await desktopSession.fetch(`${gatewayOrigin}/api/servers`, { cache: 'no-store', credentials: 'include', redirect: 'error', signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error('Unable to verify local directory selection target');
      return (await response.json()).servers;
    },
  };
  const ownsFileOpenSession = async (origin, expectedCookie) => {
    if (!origin || !expectedCookie) return false;
    const cookies = await desktopSession.cookies.get({ url: origin, name: 'kcoder_studio_session' });
    return gatewayOrigin === origin && gateway?.cookieValue === expectedCookie &&
      cookies.length === 1 && cookies[0].httpOnly && cookies[0].value === expectedCookie;
  };
  fileOpenGateway = {
    getGatewayOrigin: directoryOptions.getGatewayOrigin,
    getOwnerKey: () => gateway?.cookieValue
      ? createHash('sha256').update(gateway.cookieValue).digest('hex') : null,
    ownsLocalSession: () => ownsFileOpenSession(gatewayOrigin, gateway?.cookieValue),
    getServers: async () => {
      const origin = gatewayOrigin;
      const expectedCookie = gateway?.cookieValue;
      if (!await ownsFileOpenSession(origin, expectedCookie)) return null;
      const servers = await directoryOptions.getServers();
      return await ownsFileOpenSession(origin, expectedCookie) ? servers : null;
    },
  };
  registerDirectoryDialog({ ...directoryOptions, ipcMain, dialog, window: mainWindow });
  const localModelsOptions = localModels ? { register: (window, channelScope = '') => localModels.register(window, { channelScope,
    getGatewayOrigin: directoryOptions.getGatewayOrigin, getServers: directoryOptions.getServers }) } : null;
  localModelsOptions?.register(mainWindow);
  const storageOptions = {
    selected: desktopStorage,
    client: localStorageClient(desktopStorage, desktopStorage.env,
      gatewayEnv.KCODER_STUDIO_KCODER_BIN || sourceAppServerBinary(join(dirname(fileURLToPath(import.meta.url)), '../../..'), gatewayEnv)),
    confirmStop: async (_plan, ownerWindow) => {
      const chinese = app.getLocale().toLowerCase().startsWith('zh');
      const answer = await dialog.showMessageBox(ownerWindow, { type: 'warning', defaultId: 0, cancelId: 0,
        message: chinese ? '停止本实例的所有工作并迁移目录？' : 'Stop this instance’s work and migrate storage?',
        detail: chinese ? '所有窗口、后台工作和工具都将退出。若要等待任务完成，请先取消，任务完成后再重试。原数据会保留。'
          : 'All windows, background work and tools will exit. To wait for current tasks, cancel and retry after they finish. Original data will be kept.',
        buttons: chinese ? ['取消', '停止并迁移'] : ['Cancel', 'Stop and migrate'] });
      return answer.response === 1;
    },
    stopInstance: () => { relaunchAfterStop = false; requestQuit(0); },
  };
  const registerWindowStorage = (window, channelScope = '') => registerStorageLocations({
    ipcMain, dialog, window, getGatewayOrigin: directoryOptions.getGatewayOrigin, channelScope, ...storageOptions,
  });
  registerWindowStorage(mainWindow);
  workspaceOpen?.dispose();
  workspaceOpen = createWorkspaceOpenController({ ipcMain, getWindow: () => mainWindow,
    getGatewayOrigin: directoryOptions.getGatewayOrigin, getServers: directoryOptions.getServers });
  for (const request of pendingWorkspaceRequests.splice(0)) workspaceOpen.enqueue(request);
  const quitWithGateway = initialGateway.background ? createBackgroundQuitCommand({
    dialog, current: () => quitting ? null : gateway, quit: requestQuit,
    getLocale: () => desktopTray?.language ?? app.getLocale(), window: () => mainWindow,
  }) : undefined;
  desktopTray = createDesktopTray({
    quitWithGateway,
    Tray, Menu, ipcMain, dialog, nativeImage, window: mainWindow,
    icon: desktopIconPaths().tray,
    getGatewayOrigin: () => gatewayOrigin ?? '', isQuitting: () => quitting, requestQuit,
    requestWindowClose: () => {
      if (additionalWindows.size) { primaryHiddenForOtherWindows = true; mainWindow.hide(); }
      else requestQuit(0);
    },
  });
  const menuCommand = command => (_item, focused) => sendDesktopMenuCommand(command, focused, mainWindow, additionalWindows, gatewayOrigin ?? '');
  const menuTemplate = applicationMenuTemplate({
    quitWithGateway, locale: app.getLocale(),
    newWindow: () => {
      void openAdditionalWindow({ BrowserWindow, Menu, ipcMain, dialog, shell, nativeImage, windows: additionalWindows,
        partition: desktopPartition, getGatewayOrigin: () => gatewayOrigin ?? '', createMenu: () => Menu.buildFromTemplate(menuTemplate),
        customMenu, directoryOptions, registerWindowStorage, localModelsOptions, groupAttention: true, localMicrophone: true,
        registerBrowser: (window, channelScope) => registerWorkspaceBrowser({
          window, channelScope, ipcMain, session, WebContentsView, Menu, clipboard,
          locale: app.getLocale(), getOrigin: () => gatewayOrigin ?? '',
        }),
        windowsImagePaste: process.platform === 'win32',
        appUpdateEnabled: Boolean(studioUpdateRepository), isQuitting: () => quitting, requestQuit,
        onLastClosed: () => {
          if (primaryHiddenForOtherWindows && mainWindow && !mainWindow.isDestroyed() && !quitting) mainWindow.show();
          primaryHiddenForOtherWindows = false;
        },
      }).then(bindLoginRecovery).catch(error => dialog.showErrorBox('无法新建窗口', error.message));
    },
    newChat: menuCommand('new-chat'), newTemporaryChat: menuCommand('new-temporary-chat'),
    openFolder: menuCommand('open-folder'), canLogout: false,
    openSettings: (_item, focused) => {
      const target = focused ?? mainWindow;
      if (target && !target.isDestroyed() && (target === mainWindow || additionalWindows.has(target)) && gatewayOrigin && isTrustedGatewayUrl(target.webContents.getURL(), gatewayOrigin)) {
        target.webContents.send('kcoder:tray:settings');
      }
    },
    openAutomations: (_item, focused) => {
      const target = focused ?? mainWindow;
      if (target && !target.isDestroyed() && (target === mainWindow || additionalWindows.has(target)) && gatewayOrigin && isTrustedGatewayUrl(target.webContents.getURL(), gatewayOrigin)) {
        void target.webContents.executeJavaScript("history.pushState({}, '', '/automations'); window.dispatchEvent(new PopStateEvent('popstate'));")
          .catch(error => console.error("Failed to open scheduled tasks", error));
      }
    },
    quit: () => requestQuit(0),
  });
  const applicationMenu = Menu.buildFromTemplate(menuTemplate);
  Menu.setApplicationMenu(applicationMenu);
  if (customMenu) registerDesktopMenu({ ipcMain, window: mainWindow, menu: applicationMenu, getGatewayOrigin: () => gatewayOrigin ?? "" });

  attachTrustedNavigation({ webContents: mainWindow.webContents, getGatewayOrigin: () => gatewayOrigin ?? '', shell,
    warn: message => console.warn(message) });
  const loadedWindow = mainWindow;
  const windowOwner = { currentWindow: () => mainWindow, isQuitting: cancelled };
  const initialRecovery = monitorGateway(gateway);
  bindLoginRecovery(mainWindow);
  observeStartup('renderer_loading');
  try { await loadedWindow.loadURL(initialGateway.baseUrl); }
  catch (error) {
    if (cancelled() || !mainWindow || mainWindow.isDestroyed()) return;
    if (gateway === initialGateway) throw error;
    await initialRecovery;
    if (quitting || !gateway) return;
  }
  observeStartup('renderer_document_loaded');
  if (mainWindow !== loadedWindow || !await presentWorkbench(loadedWindow, startupAbort.signal, observeStartup)) return;
  if (mainWindow !== loadedWindow || cancelled()) return;
  if (process.env.KCODER_E2E_AUTH_OBSERVE === '1') {
    console.log(JSON.stringify({ event: 'native_desktop_window_observed',
      ...ownedDesktopWindowObservation(loadedWindow, windowOwner, 'load_complete') }));
  }
  observeStartup('renderer_ready');
  console.log(`KCoder Studio desktop ready: ${gateway.baseUrl}`);
}

async function afterDesktopStartup() {
  if (quitting || !mainWindow || mainWindow.isDestroyed()) return;
  fileAssociationTask = ensureFileOpenCandidates({ packaged: app.isPackaged })
    .catch(() => console.warn('WINDOWS_OPEN_WITH_REGISTRATION_UNCONFIRMED'));
  if (process.env.KCODER_STUDIO_DESKTOP_SMOKE_MS) {
    console.log(`KCODER_STARTUP_WINDOW workbench ${mainWindow.id} ${BrowserWindow.getAllWindows().length}`);
  }
  const screenshotPath = process.env.KCODER_STUDIO_DESKTOP_SCREENSHOT;
  if (screenshotPath) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_500));
    const image = await mainWindow.webContents.capturePage();
    await mkdir(dirname(screenshotPath), { recursive: true });
    await writeFile(screenshotPath, image.toPNG());
    console.log(`KCoder Studio desktop screenshot: ${screenshotPath}`);
  }
  const smokeMs = Number(process.env.KCODER_STUDIO_DESKTOP_SMOKE_MS || 0);
  if (Number.isFinite(smokeMs) && smokeMs > 0) {
    const timer = setTimeout(() => requestQuit(0), smokeMs);
    timer.unref?.();
  }
}

app.setName("KCoder Studio");
if (process.platform === "win32") app.setAppUserModelId("dev.kcoder.studio");
registerTaskbarIcon(app, "dev.kcoder.studio");
const storageInstallation = parseStorageInstallationArguments(process.argv, { platform: process.platform });
const preparingWindowsStartup = storageInstallation !== null;
if (storageInstallation?.firstLaunchUserData) {
  configureStorageFirstLaunchDialog({ app, userData: storageInstallation.firstLaunchUserData });
}
const { desktopStorage, storageFailure } = preparingWindowsStartup ? {} : await configureDesktopStorage({ app,
  prepareInitialSelection: async selected => {
    if (!await shouldOfferStorageFirstLaunch(selected)) return false;
    const result = await runStorageFirstLaunch({ program: process.execPath, args: desktopLaunchArguments(),
      cwd: selected.context.home });
    if (result.state === 'cancelled') throw Object.assign(new Error('STORAGE_FIRST_LAUNCH_CANCELLED'), { code: 'STORAGE_FIRST_LAUNCH_CANCELLED' });
    return true;
  },
  createStartupClient: selected => localStorageClient(selected) }).then(
    desktopStorage => ({ desktopStorage }), storageFailure => ({ storageFailure }));

if (!preparingWindowsStartup && !desktopStorage) {
  stopAfterStorageFailure({ app, dialog, error: storageFailure });
} else if (preparingWindowsStartup) {
  // NSIS runs this before offering to open Studio. Resolve and confirm the
  // installing user's selection without a business window, Gateway, or instance.
  (async () => {
    let home = app.getPath('home');
    let platformConfig = app.getPath('appData');
    if (storageInstallation.repairMobileLedger) {
      if (process.platform !== 'win32' || !app.isPackaged) {
        throw Object.assign(new Error('STORAGE_INSTALL_PACKAGED_WINDOWS_REQUIRED'), { code: 'STORAGE_INSTALL_PACKAGED_WINDOWS_REQUIRED' });
      }
      ({ userProfile: home, appData: platformConfig } = await readWindowsCurrentIdentity());
    } else {
      await prepareWindowsProfileStartup({ env: process.env });
    }
    const loadOptions = { env: process.env, home, platformConfig, consumer: 'desktop' };
    const repairOptions = storageInstallation.repairMobileLedger ? { loadOptions,
      resourcesPath: process.resourcesPath, metadataPath: join(app.getAppPath(), 'package.json') } : null;
    if (repairOptions) await prepareWindowsInstallMobileLedger(repairOptions);
    const loadSelected = async () => {
      const selected = await loadStorageContext(loadOptions);
      // Legacy tmp lives inside its source. Use the normal new-layout target
      // defaults for omitted fields; Native preview still owns source discovery.
      return selected.paths.layout === 'legacy' ? initialStorageDefaults(selected) : selected;
    };
    let intent = storageInstallation;
    let initialSelection;
    if (storageInstallation.firstLaunchUserData) {
      const initial = await loadStorageContext(loadOptions);
      if (!await shouldOfferStorageFirstLaunch(initial)) {
        return 'complete';
      }
      initialSelection = await initialStorageDefaults(initial);
      await app.whenReady();
      intent = await chooseStorageFirstLaunch({ dialog,
        selected: initialSelection, locale: app.getLocale() });
      if (!intent) return 'cancelled';
    } else if (intent.dataRoot || intent.cacheRoot) {
      const initial = await loadStorageContext(loadOptions);
      if (await shouldOfferStorageFirstLaunch(initial)) initialSelection = await initialStorageDefaults(initial);
    }
    const result = await applyStorageInstallation({ intent, loadSelected, initialSelection,
      createClient: selected => localStorageClient(selected), confirm: confirmStorageInstallation });
    if (repairOptions && result?.disposition === 'complete') {
      await prepareWindowsInstallMobileLedger({ ...repairOptions, operationId: result.plan.operationId });
    }
    return result?.state === 'cancelled' ? 'cancelled' : 'complete';
  })().then(state => {
      if (storageInstallation.firstLaunchUserData) {
        process.stdout.write(`${STORAGE_FIRST_LAUNCH_REPLY}${JSON.stringify({ version: 1, state })}\n`, () => app.exit(0));
      } else app.exit(0);
    }, error => {
      const reason = error?.code === 'WINDOWS_ACCOUNT_IDENTITY_UNAVAILABLE' &&
        ['system_directory_unavailable', 'timeout', 'execution_failed', 'invalid_identity',
          'powershell_unavailable', 'unsupported_platform'].includes(error.reason) ? ` ${error.reason}` : '';
      const code = /^[A-Z][A-Z0-9_]{0,95}$/.test(error?.code) ? error.code : 'UNKNOWN';
      const exitCode = storageInstallation.repairMobileLedger ? storagePreparationExitCode(code) : 1;
      process.stderr.write(`KCODER_INSTALL_PROFILE_PREPARATION_FAILED ${code}${reason}\n`, () => app.exit(exitCode));
    });
} else if (!app.requestSingleInstanceLock(encodeOpenArguments(process.argv, process.cwd()))) {
  app.quit();
} else {
  fileOpen = createFileOpenController({ ipcMain, getWindow: () => mainWindow,
    getGatewayOrigin: () => fileOpenGateway?.getGatewayOrigin() ?? '',
    getOwnerKey: () => fileOpenGateway?.getOwnerKey() ?? null,
    getServers: () => fileOpenGateway?.getServers() ?? null,
    ownsLocalSession: () => fileOpenGateway?.ownsLocalSession() ?? false,
    readLocalFile: process.platform === 'win32' ? readLocalFile : undefined,
    saveLocalFile: process.platform === 'win32' ? saveLocalFile : undefined,
  });
  // Register the receiver before the cache/resource awaits can yield to a
  // second instance. Initial arguments precede subsequently forwarded ones.
  app.on("second-instance", (_event, argv, cwd, original) => {
    // Chromium may reorder switches; preserve the invoking process's original arguments.
    const command = readOpenArguments(argv, cwd, original);
    acceptOpenArguments(command.argv, command.cwd);
    if (!mainWindow || (startupWindow && !mainWindow.isVisible())) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  acceptOpenArguments(process.argv, process.cwd());
  if (app.isPackaged) {
    const metadataPath = join(app.getAppPath(), "package.json");
    packagedMetadata = readFile(metadataPath, 'utf8').then(JSON.parse);
    packagedResourcesReady = resourcePreparation.run(() => preparePackagedStartupResources({
      resourcesPath: process.resourcesPath,
      metadataPath,
      readMetadata: () => packagedMetadata,
      signal: startupAbort.signal,
    }));
    void packagedResourcesReady.catch(() => {});
  }
  // Chromium creates its default Cache when the first window opens this partition.
  if (desktopStorage.browserCacheRoot) {
    browserCache = await prepareBrowserCache({ desktopRoot: desktopStorage.paths.desktopRoot,
      cacheRoot: desktopStorage.paths.cacheRoot, partition: desktopPartition }).catch(async error => {
      startupAbort.abort();
      await resourcePreparation.stop();
      console.error('DESKTOP_BROWSER_CACHE_STARTUP_FAILED', error);
      dialog.showErrorBox('KCoder Studio', error instanceof Error ? error.message : String(error));
      reportPendingFileOpen();
      fileOpen.dispose();
      app.releaseSingleInstanceLock();
      app.exit(1);
      throw error;
    });
  }
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    requestQuit(0);
  });
  app.on("window-all-closed", () => requestQuit(0));
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => requestQuit(0));
  }

  app.whenReady().then(async () => {
    enableWindowsWorkbenchAccessibility(app);
    const studioUpdateRepository = process.platform === 'win32'
      ? packagedStudioUpdateRepository(await packagedMetadata?.catch(() => null)) : null;
    if (quitting) return;
    const options = {
      customMenu: process.platform === 'win32' || (!app.isPackaged && process.env.KCODER_STUDIO_TEST_WINDOWS_MENU === '1'),
      localModelsEnabled: process.env.KCODER_STUDIO_DISABLE_LOCAL_MODELS !== '1',
      studioUpdateRepository,
    };
    const window = createPrimaryWindow(options);
    mainWindow = window;
    fileOpen.attachWindow(window);
    if (process.env.KCODER_STUDIO_DESKTOP_SMOKE_MS) {
      window.once('show', () => console.log(`KCODER_STARTUP_WINDOW shown ${window.id} ${BrowserWindow.getAllWindows().length}`));
    }
    return runDesktopStartup({
      createWindow: () => createStartupWindow({ window, WebContentsView, session, locale: app.getLocale() }),
      publish: owned => { startupWindow = owned; },
      clear: owned => { if (startupWindow === owned) startupWindow = null; },
      isQuitting: () => quitting,
      startMain: () => prepareMainWindow(options),
      observe: observeStartup,
      cancelMain: () => { void stopGateway().catch(() => {}); },
    });
  }).then(afterDesktopStartup).catch(async (error) => {
    if (quitting) return;
    try {
      const recovered = await retryWindowsGatewayStorageStartup({ error, dialog,
        locale: app.getLocale(), signal: startupAbort.signal,
        restart: async () => { if (!quitting) relaunchAfterStop = true; } });
      if (recovered) { requestQuit(0); return; }
    } catch {
      console.warn('WINDOWS_STARTUP_RECOVERY_UNCONFIRMED');
    }
    console.error(error);
    if (!process.env.KCODER_STUDIO_DESKTOP_SMOKE_MS) {
      const recovered = await showGatewayStorageRecovery({ error, dialog, shell, locale: app.getLocale(),
        dataDirectory: error.storageDataDirectory ?? desktopStorage.paths.gatewayRoot }).catch(() => false);
      if (!recovered) dialog.showErrorBox("KCoder Studio 启动失败", error instanceof Error ? error.message : String(error));
    }
    requestQuit(1);
  });
}
