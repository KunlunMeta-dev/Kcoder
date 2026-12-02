// URL builders and redirect host policy for model and runtime downloads.
// Model bytes are bound by catalog/API sha256 and runtime archives by the pinned
// runtime manifest, so the allowlists limit where credential-free requests may go;
// they are not the integrity mechanism.
import { isSafeComponent, safeRelativeComponents } from "./download-common.mjs";

export const HUGGINGFACE_BASE = "https://huggingface.co";
export const HF_MIRROR_BASE = "https://hf-mirror.com";
export const MODELSCOPE_BASE = "https://modelscope.cn";
export const GITHUB_RELEASE_BASE = "https://github.com/ggml-org/llama.cpp/releases/download";
export const MODEL_SOURCE_ORDER = Object.freeze(["huggingface", "hf-mirror", "modelscope"]);

const HUGGINGFACE_REDIRECT_HOSTS = Object.freeze(["huggingface.co", "*.huggingface.co", "*.hf.co", "cdn-lfs*.huggingface.co"]);

/**
 * Redirect host allowlists. `*.example.com` matches one or more subdomain labels
 * (not the apex); `cdn-lfs*.huggingface.co` matches the label prefix. https:443 only.
 * User-configured runtime mirrors may redirect to any https host (see allowAnyHttpsRedirect).
 */
export const REDIRECT_ALLOWLISTS = Object.freeze({
  huggingface: HUGGINGFACE_REDIRECT_HOSTS,
  "hf-mirror": Object.freeze(["hf-mirror.com", "*.hf-mirror.com", ...HUGGINGFACE_REDIRECT_HOSTS]),
  modelscope: Object.freeze(["modelscope.cn", "*.modelscope.cn", "*.aliyuncs.com"]),
  github: Object.freeze([
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "*.githubusercontent.com",
  ]),
});

const REVISION_RE = /^[A-Za-z0-9._-]{1,128}$/;
const BUILD_RE = /^b\d{1,8}$/;
const ASSET_RE = /^[A-Za-z0-9._-]{1,200}$/;

function sourceError(detail) {
  return Object.assign(new Error(`LOCAL_MODEL_INVALID_REQUEST: ${detail}`), {
    code: "LOCAL_MODEL_INVALID_REQUEST",
    detail,
  });
}

export function validateRepo(repo) {
  if (typeof repo !== "string") throw sourceError("repo");
  const parts = repo.split("/");
  if (parts.length !== 2 || !parts.every(isSafeComponent)) throw sourceError("repo");
  return parts;
}

export function validateRevision(revision) {
  if (typeof revision !== "string" || !REVISION_RE.test(revision) || revision === "." || revision === "..") {
    throw sourceError("revision");
  }
  return revision;
}

export function encodeRepoPath(filePath) {
  const parts = safeRelativeComponents(filePath, { hidden: true });
  if (!parts) throw sourceError("path");
  return parts.map(encodeURIComponent).join("/");
}

function trimBase(base) {
  return String(base).replace(/\/+$/, "");
}

/** `https://huggingface.co/<owner>/<repo>/resolve/<commit>/<path>` */
export function huggingfaceResolveUrl({ repo, revision, path, base = HUGGINGFACE_BASE }) {
  const [owner, name] = validateRepo(repo);
  return `${trimBase(base)}/${owner}/${name}/resolve/${validateRevision(revision)}/${encodeRepoPath(path)}`;
}

/** `https://modelscope.cn/models/<owner>/<repo>/resolve/<revision>/<path>` */
export function modelscopeResolveUrl({ repo, revision, path, base = MODELSCOPE_BASE }) {
  const [owner, name] = validateRepo(repo);
  return `${trimBase(base)}/models/${owner}/${name}/resolve/${validateRevision(revision)}/${encodeRepoPath(path)}`;
}

/** `${base}/${build}/${asset}` */
export function runtimeAssetUrl({ base, build, asset }) {
  if (typeof build !== "string" || !BUILD_RE.test(build)) throw sourceError("build");
  if (typeof asset !== "string" || !ASSET_RE.test(asset) || asset.startsWith(".")) throw sourceError("asset");
  return `${trimBase(base)}/${build}/${asset}`;
}

/**
 * Normalizes a user-configured runtime mirror base: https, no credentials, query or
 * fragment, trailing slashes removed. Returns null when invalid.
 */
export function normalizeMirrorBase(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  if (value.includes("?") || value.includes("#")) return null;
  return trimBase(url.href);
}

function patternToRegExp(pattern) {
  const lower = pattern.toLowerCase();
  let source = "";
  let rest = lower;
  if (rest.startsWith("*.")) {
    source += "(?:[a-z0-9-]+\\.)+";
    rest = rest.slice(2);
  }
  source += rest
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join("[a-z0-9-]*");
  return new RegExp(`^${source}$`);
}

export function hostMatches(host, patterns) {
  const lower = String(host).toLowerCase();
  return patterns.some((pattern) => patternToRegExp(pattern).test(lower));
}

/** Policy for fetchFollowing: https on the default port and a host matching `patterns`. */
export function createRedirectPolicy(patterns) {
  const compiled = patterns.map(patternToRegExp);
  return (_fromUrl, toUrl) => {
    let url;
    try {
      url = new URL(toUrl);
    } catch {
      return false;
    }
    if (url.protocol !== "https:" || (url.port && url.port !== "443")) return false;
    const host = url.hostname.toLowerCase();
    return compiled.some((pattern) => pattern.test(host));
  };
}

/** Mirror policy: any https host (archives are sha256-pinned). */
export function allowAnyHttpsRedirect(_fromUrl, toUrl) {
  try {
    return new URL(toUrl).protocol === "https:";
  } catch {
    return false;
  }
}

export const huggingfaceRedirectPolicy = createRedirectPolicy(REDIRECT_ALLOWLISTS.huggingface);
export const hfMirrorRedirectPolicy = createRedirectPolicy(REDIRECT_ALLOWLISTS["hf-mirror"]);
export const modelscopeRedirectPolicy = createRedirectPolicy(REDIRECT_ALLOWLISTS.modelscope);
export const githubRedirectPolicy = createRedirectPolicy(REDIRECT_ALLOWLISTS.github);

/** Production model source endpoints; tests replace base and allowRedirect. */
export function defaultModelSources() {
  return {
    huggingface: { base: HUGGINGFACE_BASE, allowRedirect: huggingfaceRedirectPolicy },
    "hf-mirror": { base: HF_MIRROR_BASE, allowRedirect: hfMirrorRedirectPolicy },
    modelscope: { base: MODELSCOPE_BASE, allowRedirect: modelscopeRedirectPolicy },
  };
}

/** Maps a transport endpoint to the repository kind used by catalog and registry records. */
export function modelSourceKind(endpoint) {
  return endpoint === "hf-mirror" ? "huggingface" : endpoint;
}

export function modelResolveUrl(endpoint, ref, sources = defaultModelSources()) {
  const base = sources[endpoint]?.base;
  const kind = modelSourceKind(endpoint);
  if (base && kind === "huggingface") return huggingfaceResolveUrl({ ...ref, base });
  if (base && kind === "modelscope") return modelscopeResolveUrl({ ...ref, base });
  throw sourceError("source kind");
}

/**
 * Ordered runtime asset sources: each valid mirror first, then the GitHub release base.
 * Invalid mirrors are skipped (settings validation owns user-facing rejection).
 */
export function runtimeAssetSources({
  mirrors = [],
  build,
  asset,
  githubBase = GITHUB_RELEASE_BASE,
  githubAllowRedirect = githubRedirectPolicy,
  mirrorAllowRedirect = allowAnyHttpsRedirect,
  normalizeMirror = normalizeMirrorBase,
}) {
  const out = [];
  const seen = new Set();
  for (const mirror of mirrors.slice(0, 8)) {
    const base = normalizeMirror(mirror);
    if (!base || seen.has(base)) continue;
    seen.add(base);
    const url = runtimeAssetUrl({ base, build, asset });
    out.push({ kind: "mirror", url, host: new URL(url).host, allowRedirect: mirrorAllowRedirect });
  }
  const url = runtimeAssetUrl({ base: githubBase, build, asset });
  out.push({ kind: "github", url, host: new URL(url).host, allowRedirect: githubAllowRedirect });
  return out;
}
