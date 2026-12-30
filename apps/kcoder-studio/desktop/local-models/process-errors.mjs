// Coded errors shared by the llama-server supervision modules (launch, instance,
// scheduler, proxy). Messages start with the LocalModelErrorCode so renderers can
// extract it with /LOCAL_MODEL_[A-Z0-9_]+/ (see contract.d.ts).

const MAX_DETAIL_LENGTH = 512;

export function boundedDetail(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim();
  if (!text) return null;
  return text.length > MAX_DETAIL_LENGTH ? `${text.slice(0, MAX_DETAIL_LENGTH)}…` : text;
}

/** Creates an Error whose message starts with `code` and carries `{ code, detail, action }`. */
export function localModelError(code, detail = null, { action = null, cause, extra } = {}) {
  const bounded = boundedDetail(detail);
  const error = new Error(bounded ? `${code}: ${bounded}` : code, cause === undefined ? undefined : { cause });
  error.code = code;
  error.detail = bounded;
  error.action = action;
  if (extra) Object.assign(error, extra);
  return error;
}

export function isLocalModelError(error) {
  return typeof error?.code === 'string' && /^LOCAL_MODEL_[A-Z0-9_]+$/.test(error.code);
}

/** Converts any thrown value into the contract `LocalModelError` view. */
export function errorView(error, fallbackCode = 'LOCAL_MODEL_START_FAILED') {
  if (isLocalModelError(error)) {
    return { code: error.code, detail: error.detail ?? null, action: error.action ?? null };
  }
  return { code: fallbackCode, detail: boundedDetail(error?.message ?? error), action: null };
}

export function abortError(reason = 'cancelled') {
  const error = new Error(`Local model operation ${reason}`);
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

export function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}
