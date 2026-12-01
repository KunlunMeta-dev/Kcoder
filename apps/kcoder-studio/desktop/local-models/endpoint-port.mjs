// Persisted loopback port for the local-models endpoint proxy (`<desktopRoot>/local-models/endpoint-port`).
// Same allocation range and atomic-save pattern as desktop/desktop-port.mjs.
import { randomInt as nodeRandomInt, randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname } from 'node:path';

export const ENDPOINT_PORT_MIN = 42_000;
export const ENDPOINT_PORT_MAX = 55_000; // exclusive, as in desktop-port.mjs
const MAX_PORT_FILE_BYTES = 64;

function parsePort(text) {
  const trimmed = String(text ?? '').trim();
  if (!/^\d{1,5}$/.test(trimmed)) return null;
  const port = Number(trimmed);
  return port >= 1 && port <= 65_535 ? port : null;
}

export function canBindLoopback(port) {
  return new Promise(resolve => {
    const probe = createServer();
    probe.unref();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

async function readPortFile(fs, path) {
  try {
    const stat = await fs.lstat(path);
    if (!stat.isFile() || stat.size > MAX_PORT_FILE_BYTES) return null;
    return parsePort(await fs.readFile(path, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function savePort(fs, portFile, port) {
  await fs.mkdir(dirname(portFile), { recursive: true, mode: 0o700 });
  const temporary = `${portFile}.${randomUUID()}.tmp`;
  let file = null;
  let created = false;
  try {
    file = await fs.open(temporary, 'wx', 0o600);
    created = true;
    await file.writeFile(`${port}\n`);
    await file.sync();
    await file.close();
    file = null;
    await fs.rename(temporary, portFile);
    created = false;
  } finally {
    await file?.close().catch(() => {});
    if (created) await fs.unlink(temporary).catch(() => {});
  }
}

/**
 * Resolves the proxy port. Reuses the persisted port when it can still be bound;
 * otherwise allocates a new random port in 42000..54999 that is not excluded (e.g. the
 * Gateway's `gateway-port` value passed through `excludePortFiles`) and saves it.
 * Returns `{ port, changed, previous }`; `changed` is true when a persisted port was
 * replaced, so the integrator must re-register the Provider endpoint.
 */
export async function resolveEndpointPort({
  portFile, canBind = canBindLoopback, excludePorts = [], excludePortFiles = [], fs = nodeFs,
  randomInt = nodeRandomInt, attempts = 32,
} = {}) {
  if (typeof portFile !== 'string' || !portFile) throw new TypeError('portFile is required');
  const excluded = new Set(excludePorts.filter(Number.isSafeInteger));
  for (const file of excludePortFiles) {
    const port = await readPortFile(fs, file).catch(() => null);
    if (port !== null) excluded.add(port);
  }
  const previous = await readPortFile(fs, portFile);
  if (previous !== null && !excluded.has(previous) && await canBind(previous)) {
    return { port: previous, changed: false, previous };
  }
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const candidate = randomInt(ENDPOINT_PORT_MIN, ENDPOINT_PORT_MAX);
    if (excluded.has(candidate) || candidate === previous || !(await canBind(candidate))) continue;
    await savePort(fs, portFile, candidate);
    return { port: candidate, changed: previous !== null, previous };
  }
  const error = new Error('LOCAL_MODEL_ENDPOINT_UNAVAILABLE: unable to allocate a loopback port');
  error.code = 'LOCAL_MODEL_ENDPOINT_UNAVAILABLE';
  throw error;
}
