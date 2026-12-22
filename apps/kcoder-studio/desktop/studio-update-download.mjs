import { createHash } from 'node:crypto';
import { lstat, open, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { createRedirectPolicy } from './local-models/download-sources.mjs';
import { createHttpClient, nodeTransport, readBoundedJson } from './local-models/http-client.mjs';
import { parseStudioUpdateRepository } from './studio-update-config.mjs';

const MAX_RELEASES = 100;
const MAX_RELEASE_BYTES = 8 * 1024 * 1024;
const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024;
const MAX_RELEASE_NOTES_LENGTH = 12_000;
const CHECK_TIMEOUT_MS = 25_000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const SHA256 = /^[a-f0-9]{64}$/;
const allowAssetRedirect = createRedirectPolicy(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const defaultHttp = createHttpClient({ transport: nodeTransport() });

const messages = {
  source_unavailable: 'The configured Studio update source is unavailable.',
  rate_limit: 'The Studio update source has rate-limited requests. Try again later.',
  invalid_release: 'Studio update information could not be verified.',
  integrity: 'The downloaded Studio installer does not match its release information.',
  storage: 'The Studio installer could not be saved to temporary storage.',
  cancelled: 'The Studio update was cancelled.',
  timeout: 'The Studio update request timed out.',
  network: 'Could not connect to the Studio update source.',
};

class StudioUpdateError extends Error {
  constructor(code) {
    super(messages[code]);
    this.code = code;
  }
}

function repositoryPath(owner, repo) {
  if (typeof owner !== 'string' || typeof repo !== 'string' || owner.includes('/') || repo.includes('/') ||
    !parseStudioUpdateRepository(`${owner}/${repo}`)) {
    throw new StudioUpdateError('source_unavailable');
  }
  return `${owner}/${repo}`;
}

function parseVersion(value) {
  const match = typeof value === 'string' ? VERSION.exec(value) : null;
  return match && match[0] === value ? match.slice(1).map(Number) : null;
}

function compareVersion(left, right) {
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

function installerName(version, name, signerSha256) {
  const prefix = `KCoder-Studio-Setup-${version}-win-x64`;
  if (name === prefix + '.exe') return name;
  if (signerSha256 && SHA256.test(signerSha256) && typeof name === 'string' &&
      name.startsWith(prefix) && /^-[0-9a-f]{9}-self-signed[.]exe$/.test(name.slice(prefix.length))) return name;
  return null;
}

function installerUrl(repository, version, name) {
  return `https://github.com/${repository}/releases/download/v${version}/${name}`;
}

function verifiedAsset(repository, version, asset, signerSha256) {
  const name = installerName(version, asset?.name, signerSha256);
  if (!name) throw new StudioUpdateError('invalid_release');
  const url = installerUrl(repository, version, name);
  if (asset?.name !== name || asset.url !== url || !Number.isSafeInteger(asset.size) ||
    asset.size < 1 || asset.size > MAX_INSTALLER_BYTES || typeof asset.sha256 !== 'string' ||
    asset.sha256.length !== 64 || !SHA256.test(asset.sha256)) {
    throw new StudioUpdateError('invalid_release');
  }
  return { name, url, size: asset.size, sha256: asset.sha256 };
}

function selectUpdate(releases, repository, currentVersion, installed, signerSha256) {
  if (!Array.isArray(releases) || releases.length > MAX_RELEASES) throw new StudioUpdateError('invalid_release');
  const candidates = [];
  let hasPublishedInstaller = false;
  for (const release of releases) {
    if (release?.draft !== false || release.prerelease !== false || typeof release.tag_name !== 'string' ||
      !release.tag_name.startsWith('v')) continue;
    const version = release.tag_name.slice(1);
    const parts = parseVersion(version);
    if (!parts) continue;
    if (!Array.isArray(release.assets)) throw new StudioUpdateError('invalid_release');
    const assets = release.assets.filter(asset => installerName(version, asset?.name, signerSha256));
    if (compareVersion(parts, installed) > 0) {
      if (assets.length > 0) candidates.push({ release, version, parts, assets });
    } else if (assets.length === 1 && assets[0].state === 'uploaded') {
      hasPublishedInstaller = true;
    }
  }

  candidates.sort((left, right) => compareVersion(right.parts, left.parts));
  const candidate = candidates[0];
  if (!candidate) {
    if (!hasPublishedInstaller) throw new StudioUpdateError('source_unavailable');
    return null;
  }
  const { release, version, assets } = candidate;
  if (candidates[1]?.version === version || assets.length !== 1 || assets[0].state !== 'uploaded') {
    throw new StudioUpdateError('invalid_release');
  }
  const [asset] = assets;
  const artifact = verifiedAsset(repository, version, {
    name: asset.name,
    url: asset.browser_download_url,
    size: asset.size,
    sha256: typeof asset.digest === 'string' && asset.digest.startsWith('sha256:') ? asset.digest.slice(7) : null,
  }, signerSha256);
  const notes = typeof release.body === 'string' ? release.body : '';
  const proofs = signerSha256 ? [...notes.matchAll(/<!-- kcoder-update-v1 ([A-Za-z0-9+/]{340,1366}={0,2}) -->/g)] : [];
  if (proofs.length > 1) throw new StudioUpdateError('invalid_release');
  const proof = proofs[0];
  return Object.freeze({
    ...(proof ? { proof: proof[1] } : {}),
    currentVersion,
    version,
    ...(typeof release.body === 'string' ? { body: (proof ? notes.replace(proof[0], '').trim() : notes).slice(0, MAX_RELEASE_NOTES_LENGTH) } : {}),
    artifact: Object.freeze(artifact),
  });
}

function requestError(error, callerSignal, deadline) {
  if (callerSignal?.aborted) return new StudioUpdateError('cancelled');
  if (deadline.aborted || ['HTTP_TIMEOUT', 'HTTP_IDLE_TIMEOUT'].includes(error?.code)) return new StudioUpdateError('timeout');
  if (error instanceof StudioUpdateError) return error;
  if (['HTTP_BODY_INVALID', 'HTTP_BODY_TOO_LARGE', 'HTTP_HEADERS_TOO_LARGE'].includes(error?.code)) {
    return new StudioUpdateError('invalid_release');
  }
  return new StudioUpdateError('network');
}

/** Observe up to 100 recent public GitHub releases without sending credentials. */
export async function checkForStudioUpdate({ owner, repo, signerSha256, currentVersion, http = defaultHttp, signal }) {
  const repository = repositoryPath(owner, repo);
  const installed = parseVersion(currentVersion);
  if (!installed) throw new StudioUpdateError('invalid_release');
  const deadline = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  const operationSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let response;
  try {
    response = await http.request(`https://api.github.com/repos/${repository}/releases?per_page=${MAX_RELEASES}`, {
      signal: operationSignal,
      timeoutMs: 12_000,
      idleTimeoutMs: 8_000,
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    });
    if (response.status === 403 || response.status === 429) throw new StudioUpdateError('rate_limit');
    if (response.status === 404 || (response.status >= 300 && response.status < 400)) {
      throw new StudioUpdateError('source_unavailable');
    }
    if (response.status !== 200) throw new StudioUpdateError('network');
    const releases = await readBoundedJson(response, MAX_RELEASE_BYTES);
    operationSignal.throwIfAborted();
    return selectUpdate(releases, repository, currentVersion, installed, signerSha256);
  } catch (error) {
    throw requestError(error, signal, deadline);
  } finally {
    response?.abort();
  }
}

/** The caller owns the exclusive temporary directory and cleans it up after use. */
export async function downloadStudioUpdate({ update, owner, repo, signerSha256, directory, http = defaultHttp, signal, onProgress }) {
  const repository = repositoryPath(owner, repo);
  const installed = parseVersion(update?.currentVersion);
  const version = parseVersion(update?.version);
  if (!installed || !version || compareVersion(version, installed) <= 0) throw new StudioUpdateError('invalid_release');
  const { name, url, size, sha256 } = verifiedAsset(repository, update.version, update.artifact, signerSha256);
  if (typeof directory !== 'string' || !isAbsolute(directory)) throw new StudioUpdateError('storage');
  const path = join(directory, name);
  const deadline = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const operationSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let response;
  let file;
  let ownsFile = false;
  let completed = false;
  try {
    operationSignal.throwIfAborted();
    try {
      if (!(await lstat(directory)).isDirectory()) throw new StudioUpdateError('storage');
      file = await open(path, 'wx', 0o600);
      ownsFile = true;
    } catch {
      throw new StudioUpdateError('storage');
    }
    response = await http.fetchFollowing(url, {
      allowRedirect: allowAssetRedirect,
      maxRedirects: 3,
      signal: operationSignal,
      timeoutMs: 20_000,
      idleTimeoutMs: 30_000,
    });
    if (response.status !== 200) throw new StudioUpdateError('network');

    const length = response.headers['content-length'];
    const encoding = response.headers['content-encoding'];
    if ((length !== undefined && (!/^\d+$/.test(length) || Number(length) !== size)) ||
      (encoding !== undefined && encoding !== 'identity')) {
      throw new StudioUpdateError('integrity');
    }

    const hash = createHash('sha256');
    let downloadedBytes = 0;
    let lastProgressBytes = 0;
    const progressStep = Math.max(1024 * 1024, Math.ceil(size / 100));
    for await (const chunk of response.body) {
      operationSignal.throwIfAborted();
      downloadedBytes += chunk.length;
      if (downloadedBytes > size) throw new StudioUpdateError('integrity');
      try { await file.writeFile(chunk); }
      catch { throw new StudioUpdateError('storage'); }
      hash.update(chunk);
      if (downloadedBytes < size && downloadedBytes - lastProgressBytes >= progressStep) {
        lastProgressBytes = downloadedBytes;
        onProgress?.({ downloadedBytes, totalBytes: size });
      }
    }
    if (downloadedBytes !== size || hash.digest('hex') !== sha256) throw new StudioUpdateError('integrity');
    try { await file.close(); }
    catch { throw new StudioUpdateError('storage'); }
    file = null;
    operationSignal.throwIfAborted();
    onProgress?.({ downloadedBytes, totalBytes: size });
    operationSignal.throwIfAborted();
    completed = true;
    return path;
  } catch (error) {
    throw requestError(error, signal, deadline);
  } finally {
    response?.abort();
    await file?.close().catch(() => {});
    if (ownsFile && !completed) await unlink(path).catch(() => {});
  }
}
