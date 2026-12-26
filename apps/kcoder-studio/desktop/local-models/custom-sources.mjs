// Custom GGUF source resolution for Hugging Face and ModelScope URLs (design §6.6).
// Only fixed URL shapes are accepted; metadata comes from public APIs without
// credentials, and every candidate carries the sha256 that later binds its bytes.
import { SHA256_RE, isSafeComponent, localModelError, safeRelativeComponents } from "./download-common.mjs";
import { defaultModelSources } from "./download-sources.mjs";
import { isRetryableHttpError, readBoundedJson } from "./http-client.mjs";
import { isOwnedRelativePath, ownedModelRelativePath } from "./paths.mjs";

export const MAX_API_BODY_BYTES = 8 * 1024 * 1024;
export const MAX_TREE_ENTRIES = 20_000;
const MAX_TREE_PAGES = 50;
const MAX_CANDIDATES = 2_000;
const REVISION_RE = /^[A-Za-z0-9._-]{1,128}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const SHARD_RE = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;

function unsupported(detail) {
  return localModelError("LOCAL_MODEL_URL_UNSUPPORTED", detail);
}

function validRevision(value) {
  return typeof value === "string" && REVISION_RE.test(value) && value !== "." && value !== "..";
}

/**
 * Parses a supported model URL.
 * → { source: 'huggingface'|'modelscope', repo: 'owner/name', revision: string|null,
 *     path: string|null, kind: 'repo'|'file'|'tree' }
 * Accepted:
 *   https://huggingface.co/<owner>/<repo>
 *   https://huggingface.co/<owner>/<repo>/(blob|resolve|tree)/<rev>[/<path...>]   (tree may omit path)
 *   https://modelscope.cn/models/<owner>/<repo>
 *   https://modelscope.cn/models/<owner>/<repo>/(file/view|resolve)/<rev>/<path...>
 * Hugging Face file links may carry the `?download=true` query its UI adds; any other
 * query, fragment, credentials, port or host is rejected (LOCAL_MODEL_URL_UNSUPPORTED).
 * File links must name a `.gguf` (LOCAL_MODEL_NOT_GGUF otherwise).
 */
export function parseModelUrl(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) throw unsupported("url");
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw unsupported("url");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) throw unsupported("url");
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.replace(/\/+$/, "").split("/").slice(1);
  if (segments.some((segment) => segment.length === 0)) throw unsupported("path");

  let source;
  let rest;
  if (host === "huggingface.co") {
    source = "huggingface";
    rest = segments;
  } else if (host === "modelscope.cn") {
    if (segments[0] !== "models") throw unsupported("path");
    source = "modelscope";
    rest = segments.slice(1);
  } else {
    throw unsupported("host");
  }
  if (rest.length < 2 || !isSafeComponent(rest[0]) || !isSafeComponent(rest[1])) throw unsupported("repo");
  const repo = `${rest[0]}/${rest[1]}`;
  const tail = rest.slice(2);

  let kind = "repo";
  let revision = null;
  let pathParts = [];
  if (tail.length > 0) {
    let action;
    let afterAction;
    if (source === "huggingface" && ["blob", "resolve", "tree"].includes(tail[0])) {
      action = tail[0];
      afterAction = tail.slice(1);
    } else if (source === "modelscope" && tail[0] === "file" && tail[1] === "view") {
      action = "blob";
      afterAction = tail.slice(2);
    } else if (source === "modelscope" && tail[0] === "resolve") {
      action = "resolve";
      afterAction = tail.slice(1);
    } else {
      throw unsupported("path");
    }
    if (afterAction.length < 1 || !validRevision(afterAction[0])) throw unsupported("revision");
    revision = afterAction[0];
    pathParts = afterAction.slice(1);
    if (!pathParts.every(isSafeComponent)) throw unsupported("path");
    if (action === "tree") {
      kind = pathParts.length ? "tree" : "repo";
    } else {
      if (pathParts.length === 0) throw unsupported("path");
      kind = "file";
      if (!/\.gguf$/i.test(pathParts[pathParts.length - 1])) throw localModelError("LOCAL_MODEL_NOT_GGUF", pathParts.join("/"));
    }
  }
  const query = url.search;
  if (query && !(source === "huggingface" && kind === "file" && query === "?download=true")) throw unsupported("query");
  return { source, repo, revision, path: pathParts.length ? pathParts.join("/") : null, kind };
}

/** Role heuristics: mmproj files are attachable only; draft/MTP files are auxiliary. */
export function classifyRole(filePath) {
  const base = filePath.split("/").pop().toLowerCase();
  if (base.startsWith("mmproj") || base.includes("mmproj")) return "mmproj";
  if (base.startsWith("mtp-") || base.startsWith("dflash-") || base.includes("draft")) return "auxiliary";
  return "model";
}

/**
 * Groups `-00001-of-0000N.gguf` shards under the first shard. Incomplete shard sets are
 * dropped. → candidates [{ name, size, sha256, role, shards, files: [{ path, size, sha256 }] }]
 */
export function buildCandidates(entries) {
  const singles = [];
  const groups = new Map();
  for (const entry of entries) {
    const match = SHARD_RE.exec(entry.path);
    if (!match) {
      singles.push(entry);
      continue;
    }
    const total = Number(match[3]);
    const index = Number(match[2]);
    if (total < 1 || index < 1 || index > total) continue;
    const key = `${match[1].toLowerCase()}|${total}`;
    const group = groups.get(key) ?? { total, shards: new Map() };
    group.shards.set(index, entry);
    groups.set(key, group);
  }
  const candidates = singles.map((entry) => ({
    name: entry.path,
    size: entry.size,
    sha256: entry.sha256,
    role: classifyRole(entry.path),
    shards: 1,
    files: [{ path: entry.path, size: entry.size, sha256: entry.sha256 }],
  }));
  for (const group of groups.values()) {
    if (group.shards.size !== group.total) continue;
    const files = [];
    for (let index = 1; index <= group.total; index += 1) {
      const shard = group.shards.get(index);
      files.push({ path: shard.path, size: shard.size, sha256: shard.sha256 });
    }
    candidates.push({
      name: files[0].path,
      size: files.reduce((sum, file) => sum + file.size, 0),
      sha256: files[0].sha256,
      role: classifyRole(files[0].path),
      shards: group.total,
      files,
    });
  }
  const order = { model: 0, mmproj: 1, auxiliary: 2 };
  candidates.sort((a, b) => order[a.role] - order[b.role] || a.name.localeCompare(b.name));
  return candidates.slice(0, MAX_CANDIDATES);
}

function apiStatusError(status) {
  if (status === 401 || status === 403) return localModelError("LOCAL_MODEL_SOURCE_UNAUTHORIZED", `http-${status}`);
  if (status === 404 || status === 410) return localModelError("LOCAL_MODEL_SOURCE_UNAVAILABLE", `http-${status}`);
  const retryable = status === 408 || status === 429 || (status >= 500 && status < 600);
  return localModelError("LOCAL_MODEL_SOURCE_UNAVAILABLE", `http-${status}`, { action: "retry", retryable });
}

export async function getModelSourceJson(http, url, {
  allowRedirect, signal, timeoutMs = 20_000, maxBytes = MAX_API_BODY_BYTES,
}) {
  let response;
  try {
    response = await http.fetchFollowing(url, {
      allowRedirect,
      signal,
      timeoutMs,
      idleTimeoutMs: timeoutMs,
      headers: { accept: "application/json" },
    });
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw localModelError("LOCAL_MODEL_SOURCE_UNAVAILABLE", error?.code ?? "network", { action: "retry", retryable: isRetryableHttpError(error) });
  }
  if (response.status !== 200) {
    response.abort();
    throw apiStatusError(response.status);
  }
  try {
    return { json: await readBoundedJson(response, maxBytes), headers: response.headers };
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw localModelError("LOCAL_MODEL_SOURCE_UNAVAILABLE", error?.code ?? "body", { action: "retry", retryable: isRetryableHttpError(error) });
  }
}

export function nextModelSourceLink(header, base, alternateBase = null) {
  if (typeof header !== "string") return null;
  for (const part of header.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="?next"?/i.exec(part);
    if (!match) continue;
    try {
      const next = new URL(match[1], base);
      const current = new URL(base);
      const alternateOrigin = alternateBase ? new URL(alternateBase).origin : null;
      if (next.pathname !== current.pathname || next.username || next.password || next.hash) return null;
      if (next.origin !== current.origin && next.origin !== alternateOrigin) return null;
      // Mirrors can emit an upstream Link. Read its continuation at the same endpoint.
      current.search = next.search;
      return current.href;
    } catch {
      return null;
    }
  }
  return null;
}

function normalizeLicense(value) {
  const candidate = Array.isArray(value) ? value.find((item) => typeof item === "string") : value;
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  return /^[A-Za-z0-9._+() -]{1,64}$/.test(trimmed) ? trimmed : null;
}

function acceptEntry(entries, path, size, sha256) {
  if (typeof path !== "string" || !/\.gguf$/i.test(path)) return;
  // Only paths that can become owned files (paths.mjs rules) are offered.
  if (!safeRelativeComponents(path) || !isOwnedRelativePath(`owner/repo/${path}`)) return;
  if (!Number.isSafeInteger(size) || size <= 0) return;
  const digest = typeof sha256 === "string" ? sha256.toLowerCase() : "";
  if (!SHA256_RE.test(digest)) return;
  entries.push({ path, size, sha256: digest });
}

async function huggingFaceTree(http, { base, allowRedirect, repo, commit, signal, alternateBase }) {
  const entries = [];
  let scanned = 0;
  let next = `${base}/api/models/${repo}/tree/${commit}?recursive=1`;
  for (let page = 0; next && page < MAX_TREE_PAGES; page += 1) {
    const { json, headers } = await getModelSourceJson(http, next, { allowRedirect, signal });
    if (!Array.isArray(json)) throw localModelError("LOCAL_MODEL_SOURCE_UNAVAILABLE", "tree");
    for (const item of json) {
      scanned += 1;
      if (scanned > MAX_TREE_ENTRIES) break;
      if (item?.type !== "file" || !item.lfs) continue;
      acceptEntry(entries, item.path, item.lfs.size ?? item.size, item.lfs.oid ?? item.lfs.sha256);
    }
    if (scanned > MAX_TREE_ENTRIES) break;
    next = nextModelSourceLink(headers.link, next, alternateBase);
  }
  return entries;
}

async function resolveHuggingFace({ http, parsed, official, mirror, signal }) {
  let endpoint = official;
  async function withMirrorFallback(operation) {
    try {
      return await operation(endpoint);
    } catch (error) {
      if (endpoint === mirror || !error?.retryable) throw error;
      endpoint = mirror;
      return operation(endpoint);
    }
  }

  const { repo } = parsed;
  const revision = parsed.revision ?? "main";
  const { json: meta } = await withMirrorFallback(({ base, allowRedirect }) =>
    getModelSourceJson(http, `${base}/api/models/${repo}/revision/${encodeURIComponent(revision)}`, { allowRedirect, signal }),
  );
  if (!meta || typeof meta !== "object") throw localModelError("LOCAL_MODEL_SOURCE_UNAVAILABLE", "metadata");
  if (meta.private === true || (meta.gated !== undefined && meta.gated !== false && meta.gated !== null)) {
    throw localModelError("LOCAL_MODEL_SOURCE_UNAUTHORIZED", "gated");
  }
  const commit = typeof meta.sha === "string" ? meta.sha.toLowerCase() : "";
  const requested = revision.toLowerCase();
  if (!COMMIT_RE.test(commit) || (COMMIT_RE.test(requested) && requested !== commit)) {
    throw localModelError("LOCAL_MODEL_SOURCE_UNAVAILABLE", "commit");
  }
  const entries = await withMirrorFallback(({ base, allowRedirect }) => huggingFaceTree(http, {
    base, allowRedirect, repo, commit, signal, alternateBase: base === mirror.base ? official.base : null,
  }));
  return { revision: commit, license: normalizeLicense(meta.cardData?.license), entries };
}

async function resolveModelScope({ http, parsed, base, allowRedirect, signal }) {
  const [owner, name] = parsed.repo.split("/");
  const revision = parsed.revision ?? "master";
  const url = `${base}/api/v1/models/${owner}/${name}/repo/files?Recursive=true&Revision=${encodeURIComponent(revision)}`;
  const { json } = await getModelSourceJson(http, url, { allowRedirect, signal });
  if (!json || typeof json !== "object") throw localModelError("LOCAL_MODEL_SOURCE_UNAVAILABLE", "files");
  if (json.Success === false || (json.Code !== undefined && json.Code !== 200)) {
    const message = String(json.Message ?? "").toLowerCase();
    if (/auth|permission|private|login|token/.test(message)) throw localModelError("LOCAL_MODEL_SOURCE_UNAUTHORIZED", "api");
    throw localModelError("LOCAL_MODEL_SOURCE_UNAVAILABLE", "api");
  }
  const files = json.Data?.Files;
  if (!Array.isArray(files)) throw localModelError("LOCAL_MODEL_SOURCE_UNAVAILABLE", "files");
  const entries = [];
  for (const item of files.slice(0, MAX_TREE_ENTRIES)) {
    if (item?.Type !== undefined && item.Type !== "blob") continue;
    acceptEntry(entries, item?.Path, item?.Size, item?.Sha256);
  }
  return { revision, license: null, entries };
}

/**
 * Resolves a supported URL into pinned, sha256-bound candidates.
 * → { source, repo, revision, license, candidates, selected }
 * Errors: LOCAL_MODEL_URL_UNSUPPORTED, LOCAL_MODEL_NOT_GGUF, LOCAL_MODEL_SOURCE_UNAUTHORIZED
 * (401/403, gated or private), LOCAL_MODEL_SOURCE_UNAVAILABLE (404, network, bad metadata,
 * or the named file is not listed with a sha256).
 */
export async function resolveCustomSource({ http, url, signal, endpoints = {} }) {
  const parsed = parseModelUrl(url);
  const defaults = defaultModelSources();
  const endpoint = (kind) => ({ ...defaults[kind], ...endpoints[kind] });
  const resolved =
    parsed.source === "huggingface"
      ? await resolveHuggingFace({ http, parsed, signal, official: endpoint("huggingface"), mirror: endpoint("hf-mirror") })
      : await resolveModelScope({ http, parsed, signal, ...endpoint("modelscope") });
  let entries = resolved.entries;
  if (parsed.kind === "tree") entries = entries.filter((entry) => entry.path.startsWith(`${parsed.path}/`));
  const candidates = buildCandidates(entries);
  let selected = null;
  if (parsed.kind === "file") {
    const owner = candidates.find((candidate) => candidate.files.some((file) => file.path === parsed.path));
    if (!owner) throw localModelError("LOCAL_MODEL_SOURCE_UNAVAILABLE", `not-listed:${parsed.path}`);
    selected = owner.name;
  }
  return {
    source: parsed.source,
    repo: parsed.repo,
    revision: resolved.revision,
    license: resolved.license,
    candidates,
    selected,
  };
}

/**
 * Builds model-downloader `files` for one chosen candidate (+ optional mmproj candidate).
 * relativePath = paths.mjs ownedModelRelativePath({ owner, repo, file: <path in repo> }).
 */
export function customDownloadFiles(resolution, { file, mmproj = null }) {
  const pick = (name, expectedRole) => {
    const candidate = resolution.candidates.find((item) => item.name === name);
    if (!candidate) throw localModelError("LOCAL_MODEL_INVALID_REQUEST", `candidate:${name}`);
    if (expectedRole === "model" && candidate.role !== "model") throw localModelError("LOCAL_MODEL_INVALID_REQUEST", "not-a-model");
    if (expectedRole === "mmproj" && (candidate.role !== "mmproj" || candidate.shards !== 1)) {
      throw localModelError("LOCAL_MODEL_INVALID_REQUEST", "not-an-mmproj");
    }
    return candidate;
  };
  const toFiles = (candidate, role) =>
    candidate.files.map((entry) => ({
      role,
      name: entry.path.split("/").pop(),
      relativePath: ownedModelRelativePath({
        owner: resolution.repo.split("/")[0],
        repo: resolution.repo.split("/")[1],
        file: entry.path,
      }),
      size: entry.size,
      sha256: entry.sha256,
      sources: [{ kind: resolution.source, repo: resolution.repo, revision: resolution.revision, path: entry.path }],
    }));
  const files = toFiles(pick(file, "model"), "model");
  if (mmproj) files.push(...toFiles(pick(mmproj, "mmproj"), "mmproj"));
  return files;
}
