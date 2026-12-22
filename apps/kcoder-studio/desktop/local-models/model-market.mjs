import { defaultModelSources } from './download-sources.mjs';
import { getModelSourceJson, nextModelSourceLink } from './custom-sources.mjs';
import { localModelError } from './download-common.mjs';
import { isOwnedRelativePath } from './paths.mjs';

const PAGE_SIZE = 24;
const MAX_QUERY_LENGTH = 128;
const MAX_CURSOR_LENGTH = 2048;
const SEARCH_PATH = '/api/models';
const FIELDS = ['downloads', 'gated', 'private', 'disabled', 'pipeline_tag'];
const CHAT_PIPELINES = new Set(['text-generation', 'text2text-generation', 'image-text-to-text', 'conversational']);

export function validateMarketQuery(value) {
  if (typeof value !== 'string' || value.length > MAX_QUERY_LENGTH || /[\u0000-\u001f\u007f]/.test(value)) {
    throw localModelError('LOCAL_MODEL_INVALID_REQUEST', 'market-query');
  }
  return value.trim();
}

function modelSearchUrl(base, query, cursor) {
  const url = new URL(SEARCH_PATH, base);
  url.searchParams.set('filter', 'gguf');
  url.searchParams.set('gated', 'false');
  url.searchParams.set('sort', 'downloads');
  url.searchParams.set('direction', '-1');
  url.searchParams.set('limit', String(PAGE_SIZE));
  for (const field of FIELDS) url.searchParams.append('expand[]', field);
  if (query) url.searchParams.set('search', query);
  if (cursor) url.searchParams.set('cursor', cursor);
  return url;
}

function marketEntries(items) {
  const entries = new Map();
  for (const item of items.slice(0, PAGE_SIZE)) {
    const repo = item?.id ?? item?.modelId;
    if (typeof repo !== 'string' || repo.split('/').length !== 2 || !isOwnedRelativePath(`${repo}/model.gguf`)) continue;
    if (item.private === true || item.disabled === true || (item.gated != null && item.gated !== false)) continue;
    if (item.pipeline_tag && !CHAT_PIPELINES.has(item.pipeline_tag)) continue;
    const downloads = Number.isSafeInteger(item.downloads) && item.downloads >= 0 ? item.downloads : null;
    if (!entries.has(repo.toLowerCase())) entries.set(repo.toLowerCase(), { repo, downloads });
  }
  return [...entries.values()].sort((a, b) => (b.downloads ?? -1) - (a.downloads ?? -1) || a.repo.localeCompare(b.repo));
}

async function readPage({ http, endpoint, kind, query, cursor, signal, alternateBase }) {
  const url = modelSearchUrl(endpoint.base, query, cursor);
  const { json, headers } = await getModelSourceJson(http, url.href, {
    signal,
    allowRedirect: () => false,
    timeoutMs: 8_000,
    maxBytes: 512 * 1024,
  });
  if (!Array.isArray(json)) throw localModelError('LOCAL_MODEL_SOURCE_UNAVAILABLE', 'market-list');
  const link = nextModelSourceLink(headers.link, url.href, alternateBase);
  const nextCursor = link ? new URL(link).searchParams.get('cursor') : null;
  const next = nextCursor && nextCursor !== cursor && nextCursor.length <= MAX_CURSOR_LENGTH
    ? { kind, query, cursor: nextCursor } : null;
  return { source: kind, entries: marketEntries(json), next };
}

/** Public, credential-free discovery. A continuation stays on its original endpoint. */
export async function searchModelMarket({ http, query, page = null, signal, sources = defaultModelSources() }) {
  query = validateMarketQuery(query);
  if (page && page.query !== query) throw localModelError('LOCAL_MODEL_INVALID_REQUEST', 'market-page');
  const load = kind => readPage({ http, endpoint: sources[kind], kind, query, cursor: page?.cursor, signal,
    alternateBase: kind === 'hf-mirror' ? sources.huggingface.base : null });
  if (page) return load(page.kind);
  try {
    return await load('huggingface');
  } catch (error) {
    if (!error?.retryable) throw error;
    return load('hf-mirror');
  }
}
