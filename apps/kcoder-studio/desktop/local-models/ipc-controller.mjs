// IPC surface of the local models feature for one BrowserWindow (modelled on
// directory-dialog-controller.mjs and storage-locations-controller.mjs).
//
// Channels: `kcoder:local-models:<method>` (+ `:<channelScope>` for additional
// windows), one per LocalModelsBridge method plus `subscribe`/`unsubscribe`.
// Events are pushed on `kcoder:local-models:event` only to this window while it is
// subscribed, alive and showing the trusted Gateway origin. Every handler checks the
// sender/main frame/origin, validates exact argument keys and types, re-verifies
// that `serverId` names a local target (again after any OS dialog), rejects
// concurrent calls on the same method+resource with LOCAL_MODEL_BUSY, and rethrows
// failures as bounded `LOCAL_MODEL_*` messages without stacks or absolute paths.

import { isTrustedGatewayUrl } from '../security-policy.mjs';
import { validateLaunchOptions } from './launch-args.mjs';
import { validateMarketQuery } from './model-market.mjs';

export const LOCAL_MODELS_CHANNEL_PREFIX = 'kcoder:local-models:';
export const LOCAL_MODELS_EVENT_CHANNEL = 'kcoder:local-models:event';

const BACKENDS = ['cpu', 'vulkan', 'cuda-12.4', 'cuda-13.5', 'cuda-12.8', 'rocm-10.0', 'metal'];
const MODEL_ID = /^[A-Za-z0-9._-]{1,96}$/;
const TOKEN = /^[A-Za-z0-9-]{8,128}$/;
const DOWNLOAD_ID = /^[A-Za-z0-9-]{8,64}$/;
const CODE = /^LOCAL_MODEL_[A-Z0-9_]+$/;
const MAX_DETAIL = 300;

class RequestError extends Error {
  constructor(code, detail = null) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.detail = detail;
  }
}
const invalid = detail => new RequestError('LOCAL_MODEL_INVALID_REQUEST', detail);

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function boundedString(value, max, label) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) throw invalid(label);
  return value;
}

function integer(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw invalid(label);
  return value;
}

function oneOf(value, values, label) {
  if (!values.includes(value)) throw invalid(label);
  return value;
}

function capabilities(value) {
  const keys = ['text', 'tools', 'vision', 'reasoning', 'structured_output'];
  if (!plainObject(value) || Object.keys(value).length !== keys.length || keys.some(key => typeof value[key] !== 'boolean')) throw invalid('capabilities');
}

const field = {
  serverId: value => boundedString(value, 512, 'serverId'),
  modelId: value => { if (typeof value !== 'string' || !MODEL_ID.test(value)) throw invalid('modelId'); },
  token: value => { if (typeof value !== 'string' || !TOKEN.test(value)) throw invalid('token'); },
  pageToken: value => { if (typeof value !== 'string' || !TOKEN.test(value)) throw invalid('pageToken'); },
  query: validateMarketQuery,
  downloadId: value => { if (typeof value !== 'string' || !DOWNLOAD_ID.test(value)) throw invalid('downloadId'); },
  backend: value => oneOf(value, BACKENDS, 'backend'),
  build: value => { if (typeof value !== 'string' || !/^b\d{1,8}$/.test(value)) throw invalid('build'); },
  expectedRevision: value => integer(value, 0, Number.MAX_SAFE_INTEGER, 'expectedRevision'),
  downloadSource: value => oneOf(value, ['auto', 'huggingface', 'modelscope'], 'downloadSource'),
  idleUnloadMinutes: value => oneOf(value, [0, 5, 15, 30, 60], 'idleUnloadMinutes'),
  runtimeMirrors: value => {
    if (!Array.isArray(value) || value.length > 8) throw invalid('runtimeMirrors');
    for (const item of value) boundedString(item, 512, 'runtimeMirrors');
  },
  acknowledgeRequirements: value => { if (typeof value !== 'boolean') throw invalid('acknowledgeRequirements'); },
  url: value => {
    boundedString(value, 2048, 'url');
    if (!value.startsWith('https://')) throw invalid('url');
  },
  file: value => boundedString(value, 1024, 'file'),
  mmproj: value => { if (value !== null) boundedString(value, 1024, 'mmproj'); },
  capabilities,
  contextTokens: value => integer(value, 1024, 1_048_576, 'contextTokens'),
  automaticContext: value => { if (typeof value !== 'boolean') throw invalid('automaticContext'); },
  launchOptions: validateLaunchOptions,
  maxOutputTokens: value => integer(value, 1, 1_048_575, 'maxOutputTokens'),
  mode: value => oneOf(value, ['move', 'repoint'], 'mode'),
  confirmPath: value => boundedString(value, 4096, 'confirmPath'),
  kind: value => oneOf(value, ['models', 'runtimes', 'model', 'logs'], 'kind'),
  state: value => oneOf(value, ['registered', 'removed'], 'state'),
  endpoint: value => boundedString(value, 256, 'endpoint'),
};

/**
 * Method table: required/optional keys (serverId is always required), the manager
 * function, whether an OS dialog runs, and the resource used by the BUSY guard.
 */
const METHODS = {
  refreshHardware: { keys: [], resource: () => 'host' },
  updateSettings: { keys: ['expectedRevision'], optional: ['downloadSource', 'idleUnloadMinutes', 'runtimeMirrors'], resource: () => 'settings' },
  installRuntime: { keys: ['backend'], optional: ['build'], resource: r => r.backend },
  checkRuntimeUpdate: { keys: ['backend'], resource: () => 'runtime-update' },
  cancelRuntimeInstall: { keys: ['backend'], resource: r => r.backend },
  removeRuntime: { keys: ['backend'], resource: r => r.backend },
  selectRuntime: { keys: ['backend'], resource: () => 'runtime' },
  selectRuntimeVersion: { keys: ['backend', 'build'], resource: r => r.backend },
  previewDownload: { keys: ['modelId'], resource: r => r.modelId },
  download: { keys: ['token', 'acknowledgeRequirements'], resource: r => r.token },
  pauseDownload: { keys: ['downloadId'], resource: r => r.downloadId },
  resumeDownload: { keys: ['downloadId'], resource: r => r.downloadId },
  cancelDownload: { keys: ['downloadId'], resource: r => r.downloadId },
  searchMarket: { keys: ['query'], optional: ['pageToken'], resource: () => 'market' },
  prepareMarketDownload: { keys: ['token', 'file', 'mmproj'], resource: () => 'market' },
  resolveCustom: { keys: ['url'], resource: () => 'custom' },
  addCustom: { keys: ['token', 'file', 'mmproj', 'modelId', 'capabilities', 'maxOutputTokens'], optional: ['contextTokens'], resource: r => r.modelId },
  pickImport: { keys: [], dialog: true, resource: () => 'dialog' },
  pickImportMmproj: { keys: ['token'], dialog: true, resource: () => 'dialog' },
  confirmImport: { keys: ['token', 'modelId', 'capabilities', 'contextTokens', 'maxOutputTokens'], optional: ['automaticContext'], resource: r => r.modelId },
  relocate: { keys: ['modelId'], dialog: true, resource: () => 'dialog' },
  verify: { keys: ['modelId'], resource: r => r.modelId },
  start: { keys: ['modelId'], manager: 'startModel', resource: r => r.modelId },
  stop: { keys: ['modelId'], resource: r => r.modelId },
  updateModel: { keys: ['modelId'], optional: ['contextTokens', 'maxOutputTokens', 'capabilities', 'automaticContext', 'launchOptions'], resource: r => r.modelId },
  diagnostics: { keys: ['modelId'], resource: r => r.modelId },
  previewDelete: { keys: ['modelId'], resource: r => r.modelId },
  delete: { keys: ['token'], resource: () => 'delete' },
  previewModelsDirectory: { keys: ['mode'], dialog: true, resource: () => 'dialog' },
  applyModelsDirectory: { keys: ['token'], resource: () => 'directory' },
  deleteModelsDirectoryResidue: { keys: ['confirmPath'], resource: () => 'directory' },
  openFolder: { keys: ['kind'], optional: ['modelId'], resource: r => `${r.kind}:${r.modelId ?? ''}` },
  recordRegistration: { keys: ['modelId', 'state', 'endpoint'], resource: r => r.modelId },
};

/** Bridge method names (also the preload allowlist); subscribe is handled separately. */
export const LOCAL_MODELS_METHODS = Object.freeze(['snapshot', ...Object.keys(METHODS)]);

function validateRequest(name, request) {
  const spec = METHODS[name];
  if (!plainObject(request)) throw invalid('request');
  const allowed = new Set(['serverId', ...spec.keys, ...(spec.optional ?? [])]);
  for (const key of Object.keys(request)) if (!allowed.has(key)) throw invalid(`unknown key ${key.slice(0, 64)}`);
  for (const key of ['serverId', ...spec.keys]) if (!Object.hasOwn(request, key)) throw invalid(`missing ${key}`);
  for (const key of Object.keys(request)) field[key](request[key]);
  if (name === 'openFolder' && (request.kind === 'model') !== Object.hasOwn(request, 'modelId')) throw invalid('modelId');
  if (name === 'updateModel' && Object.keys(request).length === 2) throw invalid('empty-update');
}

/** Bounded `CODE: detail` text without stacks or absolute paths. */
export function ipcErrorMessage(error) {
  const code = typeof error?.code === 'string' && CODE.test(error.code) ? error.code : 'LOCAL_MODEL_BUSY';
  let detail = CODE.test(error?.code ?? '') ? error?.detail : 'internal-error';
  if (detail === undefined || detail === null || detail === '') return code;
  detail = String(detail)
    .replace(/[A-Za-z]:\\[^\s'"]*/g, '<path>')
    .replace(/\\\\[^\s'"]+/g, '<path>')
    .replace(/(^|[\s'"(=:])\/[^\s'"]*\/[^\s'"]*/g, '$1<path>')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, MAX_DETAIL);
  return detail ? `${code}: ${detail}` : code;
}

export function registerLocalModels({ ipcMain, window, manager, getGatewayOrigin, getServers, dialog = null, channelScope = '', log = () => {} }) {
  const contents = window.webContents;
  const channel = name => `${LOCAL_MODELS_CHANNEL_PREFIX}${name}${channelScope ? `:${channelScope}` : ''}`;
  const inflight = new Set();
  let disposed = false;
  let unsubscribe = null;

  const trustedNow = () => !disposed && !window.isDestroyed() && !contents.isDestroyed?.()
    && isTrustedGatewayUrl(contents.mainFrame?.url ?? '', getGatewayOrigin());

  const authorize = event => {
    if (disposed || window.isDestroyed() || event?.sender !== contents || event.senderFrame !== contents.mainFrame
      || !isTrustedGatewayUrl(event.senderFrame?.url ?? '', getGatewayOrigin())) {
      throw invalid('untrusted-sender');
    }
  };

  const requireLocal = async serverId => {
    let servers;
    try { servers = await getServers(); } catch { throw new RequestError('LOCAL_MODEL_LOCAL_TARGET_REQUIRED', 'servers-unavailable'); }
    if (!Array.isArray(servers) || !servers.some(server => server?.id === serverId && server.transport === 'local')) {
      throw new RequestError('LOCAL_MODEL_LOCAL_TARGET_REQUIRED');
    }
  };

  const rethrow = error => {
    if (!(error instanceof RequestError) && !CODE.test(error?.code ?? '')) {
      try { log({ event: 'local-models-ipc-unexpected', name: String(error?.name ?? 'Error').slice(0, 64) }); } catch { /* ignore */ }
    }
    throw new Error(ipcErrorMessage(error));
  };

  const handlers = {
    async snapshot(event, ...args) {
      authorize(event);
      if (args.length > 1 || args[0] !== undefined) throw invalid('request');
      return manager.snapshot();
    },
    async subscribe(event, ...args) {
      authorize(event);
      if (args.length > 1 || args[0] !== undefined) throw invalid('request');
      unsubscribe ??= manager.subscribe(value => {
        if (!trustedNow()) return;
        try { contents.send(LOCAL_MODELS_EVENT_CHANNEL, value); } catch { /* window closing */ }
      });
    },
    async unsubscribe(event, ...args) {
      authorize(event);
      if (args.length > 1 || args[0] !== undefined) throw invalid('request');
      unsubscribe?.();
      unsubscribe = null;
    },
  };

  for (const [name, spec] of Object.entries(METHODS)) {
    handlers[name] = async (event, ...args) => {
      authorize(event);
      if (args.length !== 1) throw invalid('request');
      const request = args[0];
      validateRequest(name, request);
      await requireLocal(request.serverId);
      authorize(event);
      // One OS dialog per window at a time; otherwise one call per method and resource.
      const key = spec.dialog ? 'dialog' : `${name}\0${spec.resource(request)}`;
      if (inflight.has(key)) throw new RequestError('LOCAL_MODEL_BUSY', 'in-progress');
      inflight.add(key);
      try {
        const { serverId, ...rest } = request;
        const context = { window };
        if (spec.dialog) {
          context.showOpenDialog = async options => {
            if (!dialog?.showOpenDialog) throw invalid('dialog-unavailable');
            const result = await dialog.showOpenDialog(window, options);
            // A target can be edited and the page navigated while the dialog is open.
            authorize(event);
            await requireLocal(serverId);
            authorize(event);
            return result;
          };
        }
        const result = await manager[spec.manager ?? name](rest, context);
        authorize(event);
        return result;
      } finally {
        inflight.delete(key);
      }
    };
  }

  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel(name), async (event, ...args) => {
      try { return await handler(event, ...args); } catch (error) { return rethrow(error); }
    });
  }

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unsubscribe?.();
    unsubscribe = null;
    for (const name of Object.keys(handlers)) ipcMain.removeHandler(channel(name));
  };
  window.once('closed', dispose);
  return dispose;
}
