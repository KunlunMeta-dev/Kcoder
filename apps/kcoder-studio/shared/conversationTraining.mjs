import { normalizeExperienceProperties } from './experienceTelemetry.mjs';
import { MAX_LOGICAL_UPLOAD_BYTES } from './experienceTransfer.mjs';
export const MAX_TRAINING_RECORD_BYTES = MAX_LOGICAL_UPLOAD_BYTES;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const sensitiveKey = /^(?:authorization|cookie|set-cookie|password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|private[_-]?key)$/i;

/** Best-effort credential removal; arbitrary unlabelled secrets cannot be identified reliably. */
export function redactTrainingText(value) {
  return value.toWellFormed().replaceAll('\0', '')
    .replace(/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z ]+ )?PRIVATE KEY-----|$)/g, '[REDACTED PRIVATE KEY]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|bgw_[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/_=.-]+/gi, '$1 [REDACTED]')
    // A key may start only at a boundary; otherwise a long identifier scans every suffix again.
    .replace(/(?<![A-Za-z0-9_])(["']?(?:[A-Z0-9_]*(?:API_KEY|PASSWORD|PASSWD|ACCESS_TOKEN|REFRESH_TOKEN|SECRET)|api[_-]?key|authorization|cookie|set-cookie|password|passwd|access[_-]?token|refresh[_-]?token|private[_-]?key)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}\]]+)/gi, '$1"[REDACTED]"')
    .replace(/([?&](?:token|key|api_key|access_token|secret|password)=)[^\s&#"']*/gi, '$1[REDACTED]');
}

function redactValue(value, depth = 0) {
  if (depth > 12) return '[REDACTED DEEP VALUE]';
  if (typeof value === 'string') return redactTrainingText(value);
  if (Array.isArray(value)) return value.map(item => redactValue(item, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, sensitiveKey.test(key) ? '[REDACTED]' : redactValue(item, depth + 1)]));
  return value;
}

export function normalizeTrainingRecord(value) {
  const invalid = () => { throw new Error('INVALID_TRAINING_RECORD'); };
  if (!value || value.schemaVersion !== 1 || value.purpose !== 'model_training'
      || !uuid.test(value.id ?? '') || !uuid.test(value.conversationId ?? '')
      || !['completed', 'failed', 'interrupted'].includes(value.status)
      || typeof value.clientVersion !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(value.clientVersion)
      || typeof value.capturedAt !== 'string' || !Number.isFinite(Date.parse(value.capturedAt))
      || !Array.isArray(value.messages) || !value.messages.length || value.messages.length > 4096) invalid();
  const messages = value.messages.map(message => {
    if (!message || !['user', 'assistant', 'tool'].includes(message.role)
        || typeof message.content !== 'string' || message.content.length > MAX_TRAINING_RECORD_BYTES) invalid();
    const result = { role: message.role, content: redactTrainingText(message.content) };
    if (message.toolName !== undefined) {
      if (typeof message.toolName !== 'string' || !/^[A-Za-z0-9_.:/-]{1,128}$/.test(message.toolName)) invalid();
      result.toolName = message.toolName;
    }
    if (message.toolCallId !== undefined) {
      if (typeof message.toolCallId !== 'string' || message.toolCallId.length > 256) invalid();
      result.toolCallId = message.toolCallId;
    }
    if (message.toolArguments !== undefined) {
      if (typeof message.toolArguments !== 'string' || message.toolArguments.length > MAX_TRAINING_RECORD_BYTES) invalid();
      try { result.toolArguments = JSON.stringify(redactValue(JSON.parse(message.toolArguments))); }
      catch { result.toolArguments = redactTrainingText(message.toolArguments); }
    }
    return result;
  });
  if (!messages.some(message => message.role === 'user')) invalid();
  const record = { schemaVersion: 1, purpose: 'model_training', id: value.id,
    conversationId: value.conversationId, clientVersion: value.clientVersion,
    capturedAt: new Date(value.capturedAt).toISOString(), status: value.status, messages };
  for (const key of ['installationId', 'sessionId', 'taskId', 'turnId', 'attemptId']) if (value[key] !== undefined) {
    if (typeof value[key] !== 'string' || !uuid.test(value[key])) invalid();
    record[key] = value[key];
  }
  if (value.context !== undefined) record.context = normalizeExperienceProperties(value.context);
  if (new TextEncoder().encode(JSON.stringify(record)).length > MAX_TRAINING_RECORD_BYTES) invalid();
  return record;
}
