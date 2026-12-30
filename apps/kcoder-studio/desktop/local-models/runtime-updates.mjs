// Resolve the binary release referenced by the official llama.cpp stable tag.
// The stable tag's pointer and every downloaded archive are bound to SHA-256.
import { createHash } from 'node:crypto';
import { selectRuntimeOptions, validateRuntimeManifest } from './catalog.mjs';
import { getModelSourceJson } from './custom-sources.mjs';
import { GITHUB_RELEASE_BASE, createRedirectPolicy, githubRedirectPolicy } from './download-sources.mjs';
import { isAbortError, localModelError } from './process-errors.mjs';

const GITHUB_RELEASES_API = 'https://api.github.com/repos/ggml-org/llama.cpp/releases';
const githubApiRedirect = createRedirectPolicy(['api.github.com']);
const VERSION = /^v\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const BUILD = /^b\d{1,8}$/;
const DIGEST = /^sha256:([a-f0-9]{64})$/;

function unavailable(detail) {
  return localModelError('LOCAL_MODEL_RUNTIME_UPDATE_UNAVAILABLE', detail, { action: 'retry' });
}

function releaseAsset(release, name) {
  const matches = Array.isArray(release.assets) ? release.assets.filter(asset => asset?.name === name) : [];
  if (matches.length !== 1) throw unavailable('release-asset-missing');
  const [asset] = matches;
  const sha256 = typeof asset.digest === 'string' ? DIGEST.exec(asset.digest)?.[1] : null;
  const url = `${GITHUB_RELEASE_BASE}/${release.tag_name}/${name}`;
  if (!sha256 || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.browser_download_url !== url || asset.state !== 'uploaded') {
    throw unavailable('release-asset-identity');
  }
  return { name, size: asset.size, sha256, url };
}

async function stableBuild(http, release, signal) {
  const pointer = releaseAsset(release, 'nightly-tag.txt');
  if (pointer.size > 32) throw unavailable('stable-pointer-size');
  const response = await http.fetchFollowing(pointer.url, {
    allowRedirect: githubRedirectPolicy, signal, timeoutMs: 12_000, idleTimeoutMs: 8_000,
  });
  if (response.status !== 200) { response.abort(); throw unavailable('stable-pointer-response'); }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > pointer.size) throw unavailable('stable-pointer-size');
      chunks.push(chunk);
    }
  } catch (error) {
    response.abort();
    throw error;
  }
  const bytes = Buffer.concat(chunks, size);
  if (size !== pointer.size || createHash('sha256').update(bytes).digest('hex') !== pointer.sha256) {
    throw unavailable('stable-pointer-checksum');
  }
  const build = bytes.toString('utf8').trim();
  if (!BUILD.test(build)) throw unavailable('stable-pointer-format');
  return build;
}

/** Return a host-specific manifest derived from the shipped asset naming and backend contract. */
export async function resolveStableRuntime({ http, bundled, backend, platform, arch, signal }) {
  const template = bundled.runtimes.find(row => row.platform === platform && row.arch === arch && row.backend === backend);
  if (!template) throw unavailable('backend-unavailable');
  const deadline = AbortSignal.timeout(35_000);
  const lookupSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const release = async url => (await getModelSourceJson(http, url, {
    allowRedirect: githubApiRedirect, signal: lookupSignal, timeoutMs: 12_000, maxBytes: 2 * 1024 * 1024,
  })).json;
  try {
    const stable = await release(`${GITHUB_RELEASES_API}/latest`);
    if (typeof stable?.tag_name !== 'string' || !VERSION.test(stable.tag_name) || stable.prerelease !== false || stable.draft !== false) {
      throw unavailable('invalid-stable-release');
    }
    const build = await stableBuild(http, stable, lookupSignal);
    const binary = await release(`${GITHUB_RELEASES_API}/tags/${build}`);
    if (binary?.tag_name !== build || binary.draft !== false) throw unavailable('invalid-binary-release');
    const replaceBuild = name => name.replaceAll(bundled.build, build);
    const { gpuTargets, gpuTargetsSource, ...runtime } = template;
    return validateRuntimeManifest({
      version: 1, build, semver: stable.tag_name, githubBase: GITHUB_RELEASE_BASE, license: bundled.license,
      runtimes: [{
        ...runtime, binary: replaceBuild(template.binary),
        ...(build === bundled.build && gpuTargets ? { gpuTargets, gpuTargetsSource } : {}),
        assets: template.assets.map(asset => {
          const { name, size, sha256 } = releaseAsset(binary, replaceBuild(asset.name));
          return { name, size, sha256, format: asset.format };
        }),
      }],
    });
  } catch (error) {
    if (signal?.aborted && isAbortError(error)) throw error;
    if (error?.code === 'LOCAL_MODEL_RUNTIME_UPDATE_UNAVAILABLE') throw error;
    throw unavailable(deadline.aborted ? 'release-lookup-timeout' : 'release-lookup-failed');
  }
}

export function effectiveRuntimeOptions(bundled, registry, host) {
  return selectRuntimeOptions(bundled, host).map(option => {
    const active = registry?.runtimes?.find(record => record.backend === option.backend && record.active === true);
    return active?.release ? selectRuntimeOptions(active.release, host)[0] ?? option : option;
  });
}
