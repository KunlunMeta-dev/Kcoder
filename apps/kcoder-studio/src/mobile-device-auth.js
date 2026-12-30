import { restrictPrivateFile } from './private-file-mode.js';
import { windowsPrivateDeviceStorage } from "./mobile-device-private-storage.js";
import { createBrowserSessionPersistence, createBrowserSessionOperationQueue } from './browser-session-recovery.js';
import { parseMobilePeerJson } from './mobile-peer-json.js';
import { constants } from 'node:fs';
import { mkdir, open, rename, unlink, lstat, realpath, statfs } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createServer } from 'node:net';
import { randomBytes, randomUUID, createHash, createHmac, createPrivateKey, createPublicKey, sign as cryptoSign, timingSafeEqual } from 'node:crypto';
import { validLocalRetentionRoute, validStoredBrowserRoute, validRevocationStatement, revocationRequest } from './retention-device-revocation.js';
import { canonicalGatewayConnectionUrl, connectionProofMessage, isLoopbackGatewayConnectionUrl } from '../shared/gatewayConnectionRoutes.js';
import { peerAnswerSignatureMessage, peerOfferProofMessage } from '../shared/gatewayPeerTransport.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const equal = (a, b) => validSecret(a) && validSecret(b) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const validSecret = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validRotation = value => typeof value === 'string' && /^[A-Za-z0-9-]{16,128}$/.test(value);
const pairingWindowMs = 7 * 24 * 60 * 60_000;
const maximumRevocationFacts = 512;
const maximumRetentionRoutes = 1024;
const originalDeviceAuthorities = new WeakSet();
const storeLockWaitMs = 15_000;
const relocationSnapshot = Symbol('mobile-device-storage-relocation');
const installationPreflight = Symbol('mobile-device-installation-preflight');
const v2LedgerFields = new Set([
  'version', 'identityHash', 'devices', 'browserSessions', 'retentionRoutes', 'revocations', 'experienceWriter',
  'pairingGeneration', 'webAccessGeneration', 'revocationCursor',
]);
const deviceFields = new Set(['id', 'label', 'authEpoch', 'generation', 'currentHash', 'previousHash',
  'lastRotationId', 'createdAt', 'lastUsedAt', 'expiresAt', 'absoluteExpiresAt', 'accessExpiresAt',
  'surface', 'revoked', 'completedRevocation', 'completedRetentionRoutes']);
const browserFields = new Set(['idHash', 'identityHash', 'expiresAt', 'allowedServerIds', 'retentionAuthorizationGeneration']);
const validUuid = value => typeof value === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
const routeFields = new Set(['deviceId', 'authorizationGeneration', 'route', 'sourceKind']);
const revocationFields = new Set(['statement', 'routes']);
const deliveryFields = new Set(['route', 'complete']);
const onlyFields = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(field => fields.has(field));
const experienceWriterFields = new Set(['version', 'destination', 'id', 'nonce', 'token']);

// Only untagged records participate in the device protocol. A v2 browser
// record has a different authority and must survive a downgrade unchanged.
const deviceSource = row => row?.sourceKind === undefined;
const deviceFact = row => deviceSource(row.statement);
const browserSource = (row, version) => version === 2 && row?.sourceKind === 'browserSession' &&
  validSecret(row.deviceId) && validUuid(row.authorizationGeneration);
function validStoredFact(fact, version, namespace) {
  const statement = fact?.statement;
  if (!statement || statement.gatewayNamespaceId !== namespace || !Array.isArray(fact.routes) ||
      fact.routes.length > maximumRetentionRoutes) return false;
  const browser = browserSource(statement, version);
  if (browser) {
    const { sourceKind, ...fields } = statement;
    if (!validRevocationStatement(fields)) return false;
  } else if (!validRevocationStatement(statement)) return false;
  const valid = browser ? validStoredBrowserRoute : validLocalRetentionRoute;
  return fact.routes.every(item => valid(item?.route) && typeof item.complete === 'boolean');
}

// Only accept the v2 layout whose authority fields have the same semantics
// as v1. Do not reinterpret unknown state or reset a generation counter.
function knownV2Layout(ledger) {
  if (!onlyFields(ledger, v2LedgerFields) ||
      !['pairingGeneration', 'webAccessGeneration'].every(field => ledger[field] === undefined ||
        (Number.isSafeInteger(ledger[field]) && ledger[field] >= 0)) ||
      !['retentionRoutes', 'revocations', 'browserSessions'].every(field =>
        ledger[field] === undefined || Array.isArray(ledger[field])) ||
      ledger.browserSessions?.some(row => !onlyFields(row, browserFields) ||
        (row.retentionAuthorizationGeneration !== undefined && !validUuid(row.retentionAuthorizationGeneration))) ||
      ledger.retentionRoutes?.some(row => !onlyFields(row, routeFields)) ||
      ledger.revocations?.some(row => !onlyFields(row, revocationFields) || !Array.isArray(row.routes) ||
        row.routes.some(item => !onlyFields(item, deliveryFields))) ||
      !ledger.devices.every(device => onlyFields(device, deviceFields) &&
        (device.surface === undefined || device.surface === 'mobileApp' || device.surface === 'mobileWeb') &&
        (device.revoked === undefined || typeof device.revoked === 'boolean') &&
        (device.completedRetentionRoutes === undefined || device.completedRevocation !== undefined)) ||
      new Set(ledger.devices.map(device => device.id)).size !== ledger.devices.length) return false;
  const writer = ledger.experienceWriter;
  return writer === undefined || (onlyFields(writer, experienceWriterFields) && writer.version === 1 &&
    validUuid(writer.id) &&
    validSecret(writer.nonce) && typeof writer.destination === 'string' &&
    (writer.token === undefined || typeof writer.token === 'string' && /^kcu_v1_[a-f0-9]{64}$/.test(writer.token)));
}

function decodeLedger(bytes, maximumDevices) {
  const invalid = () => new Error('Invalid mobile authorization store');
  let data;
  try {
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    data = JSON.parse(raw);
    // Reject duplicate names before using or migrating v2 authority.
    if (data?.version === 2) parseMobilePeerJson(raw);
  } catch { throw invalid(); }
  if ((data?.version !== 1 && data?.version !== 2) || !Array.isArray(data.devices) ||
      data.devices.length > maximumDevices || !validSecret(data.identityHash) ||
      (data.version === 2 && !knownV2Layout(data)) ||
      data.devices.some(device => !device || !validRotation(device.id) || !validRotation(device.authEpoch) ||
        typeof device.label !== 'string' || device.label.length > 80 ||
        !Number.isSafeInteger(device.generation) || device.generation < 0 || !validSecret(device.currentHash) ||
        (device.previousHash !== null && !validSecret(device.previousHash)) || !validRotation(device.lastRotationId) ||
        !['createdAt', 'lastUsedAt', 'expiresAt', 'absoluteExpiresAt', 'accessExpiresAt']
          .every(field => Number.isSafeInteger(device[field]) && device[field] >= 0))) throw invalid();
  return data;
}

// Retain the installer recovery path for the known, empty v2 marker.
// Nonempty v2 ledgers keep their version and all lifecycle records.
function repairableEmptyLedger(data) {
  // A browser retention generation is genuine v2 state even without mobile devices.
  return data.version === 2 && Array.isArray(data.browserSessions) &&
    !data.browserSessions.some(row => row.retentionAuthorizationGeneration !== undefined) &&
    [data.devices, data.retentionRoutes, data.revocations].every(rows => Array.isArray(rows) && rows.length === 0);
}

async function windowsStorageIdentity(path) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await windowsPrivateDeviceStorage(path);
    } catch (error) {
      // The guard reports store_busy before touching the device ledger.
      if (error?.code !== 'MOBILE_DEVICE_STORAGE_UNAVAILABLE' || error.reason !== 'store_busy' || attempt >= 2) throw error;
      await new Promise(done => setTimeout(done, 150));
    }
  }
}

/** This brand is private host authority, never a serialized device selector. */
export function requireOriginalOperationDeviceAuthorization(value) {
  if (!originalDeviceAuthorities.has(value)) throw new MobileDeviceAuthError();
  return value;
}
// OS environment credentials cannot contain NUL. Keep existing nonempty-token
// store identities, while placing the stable no-auth mode in a disjoint domain.
// The private .key isolates different installations.
export function mobileDeviceStoreIdentity(authToken) {
  if (typeof authToken !== 'string' || authToken.includes('\0')) throw new Error('Invalid mobile authorization configuration');
  return authToken || '\0kcoder.mobile-device-auth.no-auth.v1';
}
export class MobileDeviceAuthError extends Error {
  constructor(message = 'Mobile device authorization rejected', status = 401) { super(message); this.status = status; }
}

function deviceStorageError(reason, message) {
  return Object.assign(new MobileDeviceAuthError(message, 503), {
    code: 'MOBILE_DEVICE_STORAGE_UNAVAILABLE', reason,
  });
}

/** Keep the legacy kernel mutex shared by every authoritative read and write. */
async function acquireStoreMutex(storageIdentity, waitMs) {
  // A collision may block an unrelated store. Never bypass the legacy port or
  // cache an auth allow; replacing the protocol must interlock with old processes.
  const lockPort = 49152 + (parseInt(hash(storageIdentity).slice(0, 8), 16) % 16384);
  const locker = createServer(socket => socket.destroy());
  const deadline = performance.now() + waitMs;
  while (true) {
    try {
      await new Promise((done, reject) => {
        const failed = error => { locker.off('listening', listening); reject(error); };
        const listening = () => { locker.off('error', failed); done(); };
        locker.once('error', failed); locker.once('listening', listening);
        locker.listen({ host: '127.0.0.1', port: lockPort, exclusive: true });
      });
      return locker;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      if (performance.now() >= deadline) throw deviceStorageError('store_busy', 'Device authorization local store lock unavailable');
      await new Promise(done => setTimeout(done, 25));
    }
  }
}

export async function writePrivateLedger(filePath, root, encoded, { makeId = randomUUID } = {}) {
  for (let attempt = 0; ; attempt++) {
    const temporary = `${filePath}.${makeId()}.tmp`;
    let created = false, renameStarted = false, failure;
    try {
      const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      created = true;
      try { await handle.writeFile(encoded); await handle.sync(); } finally { await handle.close(); }
      renameStarted = true;
      await rename(temporary, filePath);
      created = false;
      if (process.platform !== 'win32') { const parent = await open(root, constants.O_RDONLY); try { await parent.sync(); } finally { await parent.close(); } }
    } catch (error) { failure = error; }
    try { if (created) await unlink(temporary); } catch (error) {
      if (error.code !== 'ENOENT') {
        if (failure) { try { Object.defineProperty(failure, 'cleanupError', { value: error }); } catch {} }
        throw failure || error;
      }
    }
    if (!failure) return;
    // Retry only a confirmed pre-rename space failure after the owned temporary file was removed.
    if (renameStarted || !['ENOSPC', 'EDQUOT'].includes(failure.code) || attempt >= 2) throw failure;
    await new Promise(done => setTimeout(done, 1000 * (attempt + 1)));
  }
}

/** Private Gateway ledger. Mobile refresh/access plaintext is never persisted;
 * the separate installation-upload capsule stays private to this store. */
export function createMobileDeviceAuth({ directory, identity, fixedPairingToken = '', accessTtlMs = 15 * 60_000, idleTtlMs = 0, absoluteTtlMs = 0, socketGraceMs = 5 * 60_000, maximumDevices = 128, now = Date.now, isConnectionEndpointAllowed = () => false }) {
  // Zero means no time-based expiry. Keep a finite, safe wire/store value so
  // existing clients can compare expiry without JSON Infinity becoming null.
  const deadline = (time, ttl) => ttl === 0 ? Number.MAX_SAFE_INTEGER : Math.min(Number.MAX_SAFE_INTEGER, time + ttl);
  if (!Number.isSafeInteger(maximumDevices) || maximumDevices < 1) throw new Error('Invalid mobile authorization device capacity');
  if (![accessTtlMs, idleTtlMs, absoluteTtlMs, socketGraceMs].every(value => Number.isSafeInteger(value) && value >= 0) || accessTtlMs < 100 || (idleTtlMs !== 0 && idleTtlMs < accessTtlMs) || (absoluteTtlMs !== 0 && (idleTtlMs === 0 || absoluteTtlMs < idleTtlMs)))
    throw new Error('Invalid mobile authorization lifetime');
  const root = resolve(directory, 'mobile-device-auth');
  const filePath = resolve(root, 'devices.json'); const keyPath = resolve(root, '.key');
  // Relay installations bind devices to the private installation store. Changing
  // transport or optional login credentials must not revoke paired phones.
  const identityHash = identity === null ? null : hash(identity);
  const enqueue = createBrowserSessionOperationQueue();
  let connectionIdentityPromise;
  const directoryInfo = async path => {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw deviceStorageError('unsafe_file', `Unsafe mobile authorization storage: ${path} must be an ordinary directory; select a directory without symbolic links.`);
    return info;
  };
  const hasExistingStore = async () => {
    try { await lstat(root); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  };
  const connectionIdentityForKey = key => {
    const seed = createHmac('sha256', key).update(JSON.stringify(['kcoder.mobile.connection-identity.v1'])).digest();
    const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
    const publicBytes = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
    const publicKey = publicBytes.toString('hex');
    return { privateKey, public: { version: 1, gatewayId: hash(publicBytes), publicKey } };
  };
  const readStoreFile = async (path, maximum, encoding = 'utf8') => {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > maximum) throw deviceStorageError('unsafe_file', `Unsafe mobile authorization file: ${path} must be a single-link regular file within the ${maximum}-byte limit; restore the original device authorization store.`);
      await restrictPrivateFile(file, info);
      return await file.readFile(encoding);
    } finally { await file.close(); }
  };
  const transaction = (operation, kind = 'write', upgradeLease) => {
    return enqueue(async () => {
      await mkdir(root, { recursive: true, mode: 0o700 });
      const rootIdentity = await directoryInfo(root);
      let storageIdentity;
      if (process.platform === 'win32') storageIdentity = await windowsStorageIdentity(root);
      else {
        const filesystem = await statfs(root);
        if ([0x6969, 0x517b, 0xff534d42].includes(filesystem.type)) throw new Error('Shared network mobile device storage is unsupported');
        // Tighten only the dedicated mobile store via the verified handle.
        if (rootIdentity.uid !== process.geteuid()) throw deviceStorageError('unsafe_file');
        if (rootIdentity.mode & 0o077) {
          const handle = await open(root, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
          try {
            const held = await handle.stat();
            if (held.dev !== rootIdentity.dev || held.ino !== rootIdentity.ino || held.uid !== rootIdentity.uid) {
              throw deviceStorageError('unsafe_file');
            }
            await handle.chmod(held.mode & 0o700);
          } finally { await handle.close(); }
        }
        const info = await directoryInfo(root);
        if (info.dev !== rootIdentity.dev || info.ino !== rootIdentity.ino || (info.mode & 0o077)) {
          throw deviceStorageError('unsafe_file');
        }
        storageIdentity = `local-file:${info.dev}:${info.ino}`;
      }
      const locker = await acquireStoreMutex(storageIdentity, storeLockWaitMs);
      try {
        let data, original;
        try {
          original = await readStoreFile(filePath, 1048576, null);
          data = decodeLedger(original, maximumDevices);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          data = { version: 1, identityHash: identityHash ?? hash(mobileDeviceStoreIdentity('')), devices: [] };
        }
        const repair = upgradeLease && repairableEmptyLedger(data);
        // Capture before migrations/identity reconciliation. Healthy reads never rewrite the ledger.
        const previousEncoding = original ? JSON.stringify(data) : null;
        let key;
        try { const rawKey = await readStoreFile(keyPath, 128); if (!validSecret(rawKey)) throw new Error('Invalid mobile authorization key'); key = Buffer.from(rawKey, 'hex'); }
        catch (error) {
          if (error.code !== 'ENOENT') throw error;
          if (original) throw new Error('Mobile authorization key unavailable; restore the original .key for this device store. No replacement key was generated.');
          key = randomBytes(32); const handle = await open(keyPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          try { await handle.writeFile(key.toString('hex')); await handle.sync(); } finally { await handle.close(); }
        }
        if (key.length !== 32) throw new Error('Invalid mobile authorization key');
        // Existing v1 stores have no retained allocations. Never discard pending
        // facts when pairing prunes expired devices or the login token rotates.
        data.retentionRoutes ??= [];
        data.revocations ??= [];
        validateLifecycle(data, key);
        if (repair) {
          await validateInstallationData(data, key);
          await backUpEmptyLedger(key, original, rootIdentity, upgradeLease);
          data.version = 1;
          data.browserSessions = [];
        }
        if (identityHash !== null && data.identityHash !== identityHash) {
          for (const id of new Set([...data.devices.map(device => device.id), ...data.retentionRoutes.filter(deviceSource).map(row => row.deviceId)])) revokeIn(data, key, id);
          data.identityHash = identityHash;
          data.devices = [];
          data.browserSessions = [];
        }
        const result = await operation(data, key);
        const encoded = JSON.stringify(data);
        if (Buffer.byteLength(encoded) > 1048576) throw new MobileDeviceAuthError('Device lifecycle storage capacity reached', 429);
        if (encoded === previousEncoding) return result;
        if (repair) upgradeLease.verify();
        await writePrivateLedger(filePath, root, encoded);
        return result;
      } finally { await new Promise(done => locker.close(done)); }
    }, kind);
  };
  const derive = (key, purpose, ...values) => createHmac('sha256', key).update(JSON.stringify([purpose, ...values])).digest('hex');
  const loadConnectionIdentity = () => {
    if (!connectionIdentityPromise) {
      connectionIdentityPromise = transaction(async (_data, key) => connectionIdentityForKey(key)).catch(error => {
        connectionIdentityPromise = undefined;
        throw error;
      });
    }
    return connectionIdentityPromise;
  };
  const privateVerifier = key => ({ version: 1,
    gatewayNamespaceId: derive(key, 'kcoder.retention.gateway-namespace.v1'),
    key: derive(key, 'kcoder.retention.device-revocation-verifier.v1') });
  const revokeIn = (data, key, id) => {
    const device = data.devices.find(item => item.id === id);
    if (device?.completedRevocation) return { statement: device.completedRevocation, routes: [] };
    const routes = data.retentionRoutes.filter(row => deviceSource(row) && row.deviceId === id);
    const epochs = [...new Set(routes.map(row => row.authorizationGeneration))];
    if (epochs.length > 1) throw new Error('Ambiguous registered device authority');
    const epoch = device?.authEpoch ?? epochs[0];
    if (!epoch) return data.revocations.findLast(row => deviceFact(row) && row.statement.deviceId === id) ?? null;
    let fact = data.revocations.find(row => deviceFact(row) && row.statement.deviceId === id && row.statement.authorizationGeneration === epoch);
    if (!fact) {
      if (data.revocations.length >= maximumRevocationFacts) throw new MobileDeviceAuthError('Device lifecycle storage capacity reached', 429);
      fact = { statement: { version: 1, gatewayNamespaceId: privateVerifier(key).gatewayNamespaceId,
        deviceId: id, authorizationGeneration: epoch, revocationId: randomUUID(), revokedAt: now() },
        routes: routes.filter(row => row.authorizationGeneration === epoch).map(row => ({ route: row.route, complete: false })) };
      if (fact.routes.length) data.revocations.push(fact);
      else if (device) { device.completedRevocation = fact.statement; device.completedRetentionRoutes = []; }
    }
    if (device) device.revoked = true;
    return fact;
  };
  const pairingCredential = (data, key) => {
    const window = Math.floor(now() / pairingWindowMs);
    const generation = Number.isSafeInteger(data.pairingGeneration) && data.pairingGeneration >= 0 ? data.pairingGeneration : 0;
    return {
      token: derive(key, 'mobile-pairing.v1', data.identityHash, window, generation),
      webToken: derive(key, 'mobile-web-pairing.v1', data.identityHash, window, generation),
      expiresAt: Math.min(Number.MAX_SAFE_INTEGER, (window + 1) * pairingWindowMs),
    };
  };
  const webAccessCredential = (data, key, surface) => {
    const generation = data.webAccessGeneration === undefined ? 0 : data.webAccessGeneration;
    if (!Number.isSafeInteger(generation) || generation < 0) throw new Error('Invalid Web access link generation');
    return derive(key, 'kcoder.web-access-link.v1', surface, generation);
  };
  const response = (device, key, refreshToken) => ({
    accessToken: derive(key, 'access', device.id, device.generation, device.lastRotationId), expiresAt: device.accessExpiresAt,
    accessTtlMs, refreshToken, refreshExpiresAt: device.expiresAt, deviceId: device.id, authorizationGeneration: device.authEpoch, surface: device.surface === 'mobileWeb' ? 'mobileWeb' : 'mobileApp',
    // Configuration credential rotation may revoke devices, but cannot change
    // the installation namespace or claim another installation's old scope.
    retentionNamespaceId: derive(key, 'kcoder.retention.gateway-namespace.v1'),
    stableLoginOwner: `mobile-device:${device.id}`, wsLeaseExpiresAt: Math.min(device.expiresAt, device.absoluteExpiresAt, device.accessExpiresAt + socketGraceMs),
    capabilities: { mobileRefreshV1: true, mobileDeviceManagementV1: true },
  });
  const validDevice = device => !device.revoked && device.expiresAt > now() && device.absoluteExpiresAt > now();
  const validateLifecycle = (data, key) => {
    const retentionRoutes = data.retentionRoutes ?? []; const revocations = data.revocations ?? [];
    if ((data.revocationCursor !== undefined && !validSecret(data.revocationCursor)) ||
        !Array.isArray(retentionRoutes) || retentionRoutes.length > maximumRetentionRoutes ||
        retentionRoutes.some(row => deviceSource(row)
          ? !validRotation(row?.deviceId) || !validRotation(row?.authorizationGeneration) || !validLocalRetentionRoute(row?.route)
          : !browserSource(row, data.version) || !validStoredBrowserRoute(row.route)) ||
        !Array.isArray(revocations) || revocations.length > maximumRevocationFacts ||
        revocations.some(row => !validStoredFact(row, data.version, privateVerifier(key).gatewayNamespaceId)) ||
        new Set(revocations.map(row => `${row.statement.deviceId}:${row.statement.authorizationGeneration}`)).size !== revocations.length ||
        new Set(retentionRoutes.map(row => `${row.deviceId}:${row.authorizationGeneration}:${row.route.routeId}`)).size !== retentionRoutes.length ||
        revocations.some(row => new Set(row.routes.map(item => item.route.routeId)).size !== row.routes.length) ||
        data.devices.some(device => device.completedRevocation !== undefined &&
          (!device.revoked || !validRevocationStatement(device.completedRevocation) || device.completedRevocation.gatewayNamespaceId !== privateVerifier(key).gatewayNamespaceId ||
           device.completedRevocation.deviceId !== device.id || device.completedRevocation.authorizationGeneration !== device.authEpoch ||
           !Array.isArray(device.completedRetentionRoutes) || device.completedRetentionRoutes.length > maximumRetentionRoutes || device.completedRetentionRoutes.some(id => !validSecret(id)))))
      throw new Error('Invalid mobile authorization store');
    if (data.version === 2 && revocations.length) {
      const active = new Map(data.devices.filter(device => !device.revoked).map(device => [device.id, device.authEpoch]));
      const browsers = new Map((data.browserSessions ?? []).map(row => [row.idHash, row.retentionAuthorizationGeneration]));
      if (revocations.some(({ statement }) =>
        (deviceSource(statement) ? active : browsers).get(statement.deviceId) === statement.authorizationGeneration))
        throw new Error('Invalid mobile authorization store');
    }
  };
  const inspectStore = (operation, { installation = false } = {}) => {
    return enqueue(async () => {
      let storageIdentity;
      let rootIdentity;
      try {
        rootIdentity = await directoryInfo(root);
        if (process.platform === 'win32') storageIdentity = await windowsStorageIdentity(root);
        else {
          const filesystem = await statfs(root);
          if ([0x6969, 0x517b, 0xff534d42].includes(filesystem.type)) throw new Error('Shared network mobile device storage is unsupported');
          const info = await lstat(root); storageIdentity = `local-file:${info.dev}:${info.ino}`;
        }
      } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
      const locker = await acquireStoreMutex(storageIdentity, 4000);
      try {
        let original;
        try { original = await readStoreFile(filePath, 1048576, null); }
        catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
        const data = decodeLedger(original, maximumDevices);
        const repair = installation && repairableEmptyLedger(data);
        let key;
        try { const rawKey = await readStoreFile(keyPath, 128); if (!validSecret(rawKey)) throw new Error('Invalid mobile authorization key'); key = Buffer.from(rawKey, 'hex'); }
        catch (error) {
          if (error.code !== 'ENOENT') throw error;
          if (installation) throw deviceStorageError('validation_failed', 'The original device authorization key is missing.');
          return undefined;
        }
        if (key.length !== 32) throw new Error('Invalid mobile authorization key');
        validateLifecycle(data, key);
        if (identityHash !== null && data.identityHash !== identityHash) return undefined;
        return await operation(data, key, installation ? { original, repair, rootIdentity } : undefined);
      } finally { await new Promise(done => locker.close(done)); }
    }, 'read');
  };
  const pairInTransaction = (label, allowEviction, surface) => transaction(async (data, key) => {
    const evictedDeviceIds = [];
    if (allowEviction) {
      // Expired grants can still own durable retained data. Record cleanup
      // before removing those grants from the device list.
      for (const device of data.devices) {
        if (!device.revoked && !validDevice(device)) {
          const revocation = revokeIn(data, key, device.id);
          if (!revocation?.statement) throw new Error('Unable to record mobile device revocation');
          evictedDeviceIds.push(device.id);
        }
      }
    }
    data.devices = data.devices.filter(validDevice);
    if (data.devices.length >= maximumDevices) {
      if (!allowEviction) throw new MobileDeviceAuthError('Device limit reached', 429);
      // Device records are appended in registration order; wall-clock changes
      // must not reorder FIFO eviction.
      const oldest = data.devices[0];
      const revocation = revokeIn(data, key, oldest.id);
      if (!revocation?.statement) throw new Error('Unable to record mobile device revocation');
      evictedDeviceIds.push(oldest.id);
      data.devices = data.devices.filter(device => device.id !== oldest.id && validDevice(device));
    }
    // Reserve a future revoke fact before issuing a device authority. Pending
    // cleanup is never evicted to make pairing/allocation appear successful.
    const unrecorded = new Set([...data.devices.map(device => `${device.id}:${device.authEpoch}`),
      ...data.retentionRoutes.filter(deviceSource).map(row => `${row.deviceId}:${row.authorizationGeneration}`)]
      .filter(id => !data.revocations.some(row => deviceFact(row) && `${row.statement.deviceId}:${row.statement.authorizationGeneration}` === id))).size;
    if (data.revocations.length + unrecorded >= maximumRevocationFacts) throw new MobileDeviceAuthError('Device lifecycle storage capacity reached', 429);
    const refreshToken = randomBytes(32).toString('hex'); const time = now();
    const absoluteExpiresAt = deadline(time, absoluteTtlMs);
    const device = { id: randomUUID(), label: String(label).slice(0, 80), authEpoch: randomUUID(), generation: 0, currentHash: hash(refreshToken), previousHash: null, lastRotationId: randomUUID(), createdAt: time, lastUsedAt: time, expiresAt: Math.min(deadline(time, idleTtlMs), absoluteExpiresAt), absoluteExpiresAt, accessExpiresAt: deadline(time, accessTtlMs) };
    if (surface === 'mobileWeb') device.surface = surface;
    data.devices.push(device);
    return { grant: response(device, key, refreshToken), evictedDeviceIds };
  });
  const peerPairingCredentialForProof = async (nonce, offerHash, keyId, proof) => {
    if (!/^[a-f0-9]{48}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(offerHash) ||
        !validSecret(keyId) || !validSecret(proof)) return null;
    return inspectStore(async (data, key) => {
      if (!data || !key) return null;
      const { token, webToken } = pairingCredential(data, key);
      const credential = [fixedPairingToken, token, webToken, webAccessCredential(data, key, 'mobileWeb')]
        .find(value => value && equal(hash(value), keyId));
      if (!credential) return null;
      const gatewayId = connectionIdentityForKey(key).public.gatewayId;
      const expected = createHmac('sha256', Buffer.from(credential, 'utf8'))
        .update(peerOfferProofMessage(gatewayId, nonce, offerHash), 'utf8')
        .digest('hex');
      return equal(expected, proof) ? credential : null;
    });
  };
  const validateInstallationData = async (data, key) => {
    await createBrowserSessionPersistence({ transaction: callback => callback(data), maximumSessions: maximumDevices, now });
    webAccessCredential(data, key, 'desktopWeb');
  };
  const backUpEmptyLedger = async (key, original, rootIdentity, lease) => {
    const assertOriginal = async () => {
      lease?.verify();
      const actual = await directoryInfo(root);
      if (actual.dev !== rootIdentity.dev || actual.ino !== rootIdentity.ino ||
          !(await readStoreFile(filePath, 1048576, null)).equals(original) ||
          await readStoreFile(keyPath, 128) !== key.toString('hex')) {
        throw deviceStorageError('identity_changed', 'Device authorization storage changed during installation.');
      }
    };
    await assertOriginal();
    const backup = resolve(dirname(root), `.kcoder-device-ledger-before-upgrade.${randomUUID()}.json`);
    const saved = await open(backup, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await saved.writeFile(original); await saved.sync(); } finally { await saved.close(); }
    await assertOriginal();
  };
  return {
    async [installationPreflight]() {
      const result = await inspectStore(async (data, key, { original, repair, rootIdentity }) => {
        await validateInstallationData(data, key);
        if (!repair) return { status: 'ready' };
        await backUpEmptyLedger(key, original, rootIdentity);
        // A repaired empty marker cannot authorize old browser sessions.
        await writePrivateLedger(filePath, root, JSON.stringify({ ...data, version: 1, browserSessions: [] }));
        return { status: 'repaired' };
      }, { installation: true });
      return result ?? { status: 'missing' };
    },
    // This internal port keeps both compatibility mutexes held during the
    // offline comparison. It never creates a key, reconciles login identities,
    // prunes expiry, or writes defaults into the original lifecycle ledger.
    async [relocationSnapshot](operation) {
      const expected = await directoryInfo(root).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (!expected) return undefined;
      return inspectStore(async (data, key) => {
        const before = await directoryInfo(root);
        if (before.dev !== expected.dev || before.ino !== expected.ino) throw deviceStorageError('identity_changed', 'Device authorization storage changed before acquiring its mutex');
        await createBrowserSessionPersistence({ transaction: callback => callback(data), maximumSessions: maximumDevices, now });
        webAccessCredential(data, key, 'desktopWeb');
        const ledger = await readStoreFile(filePath, 1048576);
        if (JSON.stringify(JSON.parse(ledger)) !== JSON.stringify(data)) throw deviceStorageError('identity_changed', 'Device authorization ledger changed during relocation');
        const keyBytes = await readStoreFile(keyPath, 128);
        if (keyBytes !== key.toString('hex')) throw deviceStorageError('identity_changed', 'Device authorization key changed during relocation');
        const snapshot = { ledgerDigest: hash(ledger), keyDigest: hash(keyBytes), gatewayId: connectionIdentityForKey(key).public.gatewayId };
        const result = await operation(snapshot);
        const after = await directoryInfo(root);
        if (before.dev !== after.dev || before.ino !== after.ino || await readStoreFile(filePath, 1048576) !== ledger || await readStoreFile(keyPath, 128) !== keyBytes)
          throw deviceStorageError('identity_changed', 'Device authorization storage changed during relocation');
        return result;
      });
    },
    // Separate installation write authority; never returned by device or browser APIs.
    experienceWriterStore() {
      return { update: operation => transaction(data => {
        data.experienceWriter = operation(data.experienceWriter);
        return structuredClone(data.experienceWriter);
      }) };
    },
    hasExistingStore,
    browserSessions({ upgradeLease } = {}) {
      return createBrowserSessionPersistence({
        transaction, inspect: inspectStore, maximumSessions: maximumDevices, now,
        loadInitial: async restore => await hasExistingStore() ? transaction(restore, 'write', upgradeLease) : [],
      });
    },
    webAccessLinks({ rotate = false, expectedToken } = {}) { return transaction(async (data, key) => {
      // Link revocation does not revoke existing browser sessions or paired devices.
      if (rotate) {
        if (expectedToken !== `kcweb1_${webAccessCredential(data, key, 'desktopWeb')}`)
          throw new MobileDeviceAuthError('Web access links changed; reload before replacing them', 409);
        const generation = data.webAccessGeneration ?? 0;
        if (generation >= Number.MAX_SAFE_INTEGER) throw new Error('Web access link generation exhausted');
        data.webAccessGeneration = generation + 1;
      }
      return { token: `kcweb1_${webAccessCredential(data, key, 'desktopWeb')}`,
        mobileWebToken: webAccessCredential(data, key, 'mobileWeb'), linkKind: 'persistent' };
    }); },
    async matchesBrowserAccessLink(value) {
      if (typeof value !== 'string' || !/^kcweb1_[a-f0-9]{64}$/.test(value)) return false;
      return Boolean(await inspectStore(async (data, key) => data && key && equal(value.slice(7), webAccessCredential(data, key, 'desktopWeb'))));
    },
    async getConnectionIdentity() {
      const value = await loadConnectionIdentity();
      return { ...value.public };
    },
    inspectAccessAuthorization(accessToken) {
      if (!validSecret(accessToken)) return Promise.resolve(undefined);
      return inspectStore(async (data, key) => {
        const device = data.devices.find(item => {
          const expected = derive(key, 'access', item.id, item.generation, item.lastRotationId);
          return equal(accessToken, expected);
        });
        if (!device || !validDevice(device) || device.accessExpiresAt <= now()) return undefined;
        return {
          accessTokenHash: hash(accessToken),
          expiresAt: device.accessExpiresAt,
          accessExpiresAt: device.accessExpiresAt,
          wsLeaseExpiresAt: Math.min(device.expiresAt, device.absoluteExpiresAt, device.accessExpiresAt + socketGraceMs),
          refreshExpiresAt: device.expiresAt,
          deviceId: device.id,
          authorizationGeneration: device.authEpoch,
        };
      });
    },
    async captureOriginalOperationDeviceAuthorization(accessToken) {
      if (!validSecret(accessToken)) throw new MobileDeviceAuthError();
      let transportGeneration;
      const captured = await inspectStore(async (data, key) => {
        const device = data.devices.find(item => equal(accessToken,
          derive(key, 'access', item.id, item.generation, item.lastRotationId)));
        if (!device || !validDevice(device) || device.accessExpiresAt <= now()) return null;
        transportGeneration = device.generation;
        return { deviceId: device.id, authorizationGeneration: device.authEpoch,
          namespaceId: privateVerifier(key).gatewayNamespaceId };
      });
      if (!captured) throw new MobileDeviceAuthError();
      const authority = Object.freeze({ ...captured,
        // The paired device must prove possession of its current renewal
        // credential for this one decision. Do not rotate or mint a session.
        async verifyReviewDevice(deviceId, refreshToken, allowsSurface) {
          if (deviceId !== captured.deviceId || !validSecret(refreshToken)) throw new MobileDeviceAuthError();
          const proof = await inspectStore(async (data, key) => {
            const device = data.devices.find(item => item.id === captured.deviceId && item.authEpoch === captured.authorizationGeneration);
            if (!device || !validDevice(device) || device.accessExpiresAt <= now() ||
                privateVerifier(key).gatewayNamespaceId !== captured.namespaceId ||
                (device.surface || 'mobileApp') !== 'mobileApp' || !allowsSurface('mobileApp') ||
                !equal(hash(refreshToken), device.currentHash) || transportGeneration !== device.generation) return;
            return device.generation;
          });
          if (!Number.isSafeInteger(proof)) throw new MobileDeviceAuthError();
          return proof;
        },
        async verifyReviewGeneration(generation) {
          const ok = await inspectStore(async (data,key) => {
            const device = data.devices.find(item => item.id===captured.deviceId && item.authEpoch===captured.authorizationGeneration);
            return privateVerifier(key).gatewayNamespaceId===captured.namespaceId && device && validDevice(device) &&
              device.generation===generation && device.accessExpiresAt>now();
          });
          if (!ok) throw new MobileDeviceAuthError();
        },
        async checkCurrent() {
          // Access rotation/socket expiry are transport boundaries. Original
          // operations still re-read the actual revocable durable device grant.
          const current = await inspectStore(async (data, key) => {
            const device = data.devices.find(item => item.id === captured.deviceId &&
              item.authEpoch === captured.authorizationGeneration);
            return privateVerifier(key).gatewayNamespaceId === captured.namespaceId &&
              device && validDevice(device) ? { ...captured } : null;
          });
          if (!current) throw new MobileDeviceAuthError('Original device authority revoked');
          return current;
        },
      });
      originalDeviceAuthorities.add(authority);
      return authority;
    },
    async signConnectionProof(nonce, endpoint) {
      if (typeof nonce !== 'string' || !/^[a-f0-9]{48}$/.test(nonce) ||
          canonicalGatewayConnectionUrl(endpoint) !== endpoint || isLoopbackGatewayConnectionUrl(endpoint)) {
        throw new MobileDeviceAuthError('Invalid Gateway connection proof request', 400);
      }
      let allowed = false;
      try { allowed = isConnectionEndpointAllowed(endpoint) === true; } catch { /* fail closed */ }
      if (!allowed) throw new MobileDeviceAuthError('Gateway connection endpoint is not allowed', 404);
      const value = await loadConnectionIdentity();
      return {
        version: 1,
        gatewayId: value.public.gatewayId,
        nonce,
        endpoint,
        signature: cryptoSign(null, Buffer.from(connectionProofMessage(value.public.gatewayId, nonce, endpoint)), value.privateKey).toString('hex'),
      };
    },
    async verifyPeerPairingProof(nonce, offerHash, keyId, proof) {
      return Boolean(await peerPairingCredentialForProof(nonce, offerHash, keyId, proof));
    },
    getPeerPairingCredentialForProof: peerPairingCredentialForProof,
    async signPeerAnswer(nonce, offerHash, answer) {
      if (!/^[a-f0-9]{48}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(offerHash) ||
          typeof answer !== 'string' || !answer || Buffer.byteLength(answer, 'utf8') > 64 * 1024 || answer.includes('\0')) {
        throw new MobileDeviceAuthError('Invalid Gateway peer answer', 400);
      }
      const value = await loadConnectionIdentity();
      return cryptoSign(null, Buffer.from(peerAnswerSignatureMessage(value.public.gatewayId, nonce, offerHash, answer), 'utf8'), value.privateKey).toString('hex');
    },
    getPairingCredential() { return transaction(async (data, key) => pairingCredential(data, key)); },
    rotatePairingCredential() { return transaction(async (data, key) => {
      const generation = Number.isSafeInteger(data.pairingGeneration) && data.pairingGeneration >= 0 ? data.pairingGeneration : 0;
      if (generation >= Number.MAX_SAFE_INTEGER) throw new Error('Mobile pairing credential generation exhausted');
      data.pairingGeneration = generation + 1;
      return pairingCredential(data, key);
    }); },
    matchesPairingCredential(value, surface) { return transaction(async (data, key) => {
      if (!validSecret(value)) return false;
      const pairing = pairingCredential(data, key);
      return surface === 'mobileWeb'
        ? equal(value, pairing.webToken) || equal(value, webAccessCredential(data, key, 'mobileWeb'))
        : equal(value, pairing.token);
    }); },
    async pair(label = 'Mobile device') { return (await pairInTransaction(label, false)).grant; },
    pairWithEviction(label = 'Mobile device', surface) { return pairInTransaction(label, true, surface); },
    refresh(refreshToken, rotationId, allowsSurface = () => true) { return transaction(async (data, key) => {
      if (!validSecret(refreshToken) || !validRotation(rotationId)) throw new MobileDeviceAuthError();
      const digest = hash(refreshToken);
      const device = data.devices.find(item => equal(item.currentHash, digest) || equal(item.previousHash, digest));
      if (!device || !validDevice(device)) throw new MobileDeviceAuthError();
      if (!allowsSurface(device.surface === 'mobileWeb' ? 'mobileWeb' : 'mobileApp')) throw new MobileDeviceAuthError('Public access is disabled', 403);
      if (device.lastRotationId === rotationId && device.previousHash && (equal(device.previousHash, digest) || equal(device.currentHash, digest))) {
        return response(device, key, derive(key, 'refresh', device.id, device.previousHash, rotationId));
      }
      if (!equal(device.currentHash, digest)) throw new MobileDeviceAuthError('Conflicting rotation', 409);
      const next = derive(key, 'refresh', device.id, digest, rotationId);
      device.previousHash = digest; device.currentHash = hash(next); device.lastRotationId = rotationId; device.generation++; device.lastUsedAt = now();
      if (absoluteTtlMs === 0) device.absoluteExpiresAt = Number.MAX_SAFE_INTEGER;
      device.expiresAt = Math.min(deadline(now(), idleTtlMs), device.absoluteExpiresAt); device.accessExpiresAt = Math.min(deadline(now(), accessTtlMs), device.expiresAt);
      return response(device, key, next);
    }); },
    list() { return transaction(async data => data.devices.filter(validDevice).map(({ id, label, createdAt, lastUsedAt, expiresAt }) => ({ id, label, createdAt, lastUsedAt, expiresAt }))); },
    revoke(id) { return transaction(async (data, key) => Boolean(revokeIn(data, key, id))); },
    revokeAndReadProof(id) { return transaction(async (data, key) => structuredClone(revokeIn(data, key, id)?.statement ?? null)); },
    // These APIs are for the Gateway composition root, never serialized in a
    // pairing/access/initialize response. A revoked client cannot call them.
    privateRetentionVerifier() { return transaction(async (_data, key) => privateVerifier(key)); },
    registerRetentionRoute({ deviceId, authorizationGeneration, route }) { return transaction(async data => {
      const device = data.devices.find(item => item.id === deviceId && item.authEpoch === authorizationGeneration);
      if (!device || !validDevice(device) || !validLocalRetentionRoute(route)) throw new MobileDeviceAuthError();
      const prior = data.retentionRoutes.find(row => deviceSource(row) && row.deviceId === deviceId && row.authorizationGeneration === authorizationGeneration && row.route.routeId === route.routeId);
      if (prior) return structuredClone(prior.route);
      if (data.retentionRoutes.length >= maximumRetentionRoutes) throw new MobileDeviceAuthError('Device retention route capacity reached', 429);
      // Account for the eventual durable revoke snapshot before any RPC bytes.
      const row = { deviceId, authorizationGeneration, route };
      if (Buffer.byteLength(JSON.stringify(data)) + 2 * Buffer.byteLength(JSON.stringify(row)) + 2048 > 1048576)
        throw new MobileDeviceAuthError('Device lifecycle storage capacity reached', 429);
      data.retentionRoutes.push(structuredClone(row));
      return structuredClone(route);
    }); },
    async pendingRetentionRevocations({ limit } = {}) {
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 32)) throw new Error('Invalid retention delivery budget');
      if (!await hasExistingStore()) return [];
      return transaction(async (data, key) => {
        const jobs = data.revocations.filter(deviceFact).flatMap(fact => fact.routes.filter(item => !item.complete)
          .map(item => revocationRequest(fact.statement, item.route, privateVerifier(key))));
        if (limit === undefined) return jobs;
        const ordered = jobs.map(job => ({ job, id: hash(JSON.stringify([job.statement.revocationId, job.route.routeId])) }))
          .sort((a, b) => a.id.localeCompare(b.id));
        let start = ordered.findIndex(item => !data.revocationCursor || item.id > data.revocationCursor);
        if (start < 0) start = 0;
        const selected = [...ordered.slice(start), ...ordered.slice(0, start)].slice(0, limit);
        if (selected.length) data.revocationCursor = selected.at(-1).id;
        return selected.map(item => item.job);
      });
    },
    confirmRetentionRevocation(progress) { return transaction(async data => {
      if (progress?.version !== 1 || progress.complete !== true) throw new Error('Invalid retention completion receipt');
      const fact = data.revocations.find(row => deviceFact(row) && row.statement.revocationId === progress.revocationId);
      const route = fact?.routes.find(item => item.route.routeId === progress.routeId);
      if (!route) {
        const completed = data.devices.find(device => device.completedRevocation?.revocationId === progress.revocationId);
        if (completed?.completedRetentionRoutes?.includes(progress.routeId)) return true;
        throw new Error('Unknown retention completion receipt');
      }
      route.complete = true;
      if (fact.routes.every(item => item.complete)) {
        const device = data.devices.find(item => item.id === fact.statement.deviceId && item.authEpoch === fact.statement.authorizationGeneration);
        if (device) {
          device.completedRevocation = fact.statement;
          device.completedRetentionRoutes = fact.routes.map(item => item.route.routeId);
        }
        data.retentionRoutes = data.retentionRoutes.filter(item => !deviceSource(item) || item.deviceId !== fact.statement.deviceId || item.authorizationGeneration !== fact.statement.authorizationGeneration);
        data.revocations = data.revocations.filter(item => item !== fact);
      }
      return true;
    }); },
  };
}

/** Installer-only entry. The caller resolves and fences the selected Gateway root. */
export async function prepareMobileDeviceAuthForUpgrade({ directory }) {
  if (typeof directory !== 'string' || resolve(directory) !== directory)
    throw deviceStorageError('validation_failed', 'The Gateway installation storage path is invalid.');
  return createMobileDeviceAuth({ directory, identity: null })[installationPreflight]();
}

/** Called by the offline executor while it owns the instance migration gate.
 * The callback verifies that gate; the existing store mutexes protect the two
 * ledgers here. A caller-supplied stopped flag establishes neither authority. */
export async function verifyMobileDeviceAuthRelocation({ source, finalTarget, operationId, identity, validateOffline }) {
  if (typeof operationId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(operationId) || typeof validateOffline !== 'function' ||
      typeof source !== 'string' || resolve(source) !== source || typeof finalTarget !== 'string' || resolve(finalTarget) !== finalTarget || source === finalTarget ||
      identity !== null && typeof identity !== 'string')
    throw deviceStorageError('relocation_authority_required', 'Device storage relocation requires its offline operation and final directories');
  const facts = Object.freeze({ domain: 'gateway-device-pairing', source, finalTarget, operationId });
  const authority = async () => {
    if (await validateOffline(facts) === false) throw deviceStorageError('relocation_authority_required', 'The original offline operation no longer owns device storage');
  };
  await authority();
  const original = createMobileDeviceAuth({ directory: source, identity });
  const target = createMobileDeviceAuth({ directory: finalTarget, identity });
  const result = await original[relocationSnapshot](async before => {
    await authority();
    const verified = await target[relocationSnapshot](async after => {
      if (before.ledgerDigest !== after.ledgerDigest || before.keyDigest !== after.keyDigest || before.gatewayId !== after.gatewayId)
        throw deviceStorageError('relocation_content_changed', 'Device pairing relocation must preserve the original key and complete lifecycle ledger');
      await authority();
      return { ...facts, gatewayId: before.gatewayId, ledgerDigest: before.ledgerDigest };
    });
    if (!verified) throw deviceStorageError('relocation_store_missing', 'The final device pairing store or its original identity is unavailable');
    return verified;
  });
  if (!result) throw deviceStorageError('relocation_store_missing', 'The original device pairing store or its original identity is unavailable');
  return result;
}

/** Source preflight uses the same private snapshot and compatibility mutexes.
 * It performs no installation, login reconciliation or ledger maintenance. */
export async function verifyMobileDeviceAuthRelocationSource({ source, finalTarget, operationId, validateOffline }) {
  if (typeof operationId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(operationId) || typeof validateOffline !== 'function' ||
      typeof source !== 'string' || resolve(source) !== source || typeof finalTarget !== 'string' || resolve(finalTarget) !== finalTarget || source === finalTarget)
    throw deviceStorageError('relocation_authority_required', 'Device storage relocation requires its offline operation and final directories');
  const facts = Object.freeze({ domain: 'gateway-device-pairing', source, finalTarget, operationId });
  const authority = async () => {
    if (await validateOffline(facts) === false) throw deviceStorageError('relocation_authority_required', 'The original offline operation no longer owns device storage');
  };
  await authority();
  const result = await createMobileDeviceAuth({ directory: source, identity: null })[relocationSnapshot](async value => {
    await authority();
    return { ...facts, gatewayId: value.gatewayId, ledgerDigest: value.ledgerDigest };
  });
  if (!result) throw deviceStorageError('relocation_store_missing', 'The original device pairing store or its original identity is unavailable');
  return result;
}
