export const MAX_EXPERIENCE_BATCH_BYTES = 256 * 1024;
export const EXPERIENCE_EVENT_NAMES = new Set([
  'client.started', 'client.active', 'client.ended', 'startup.ready', 'navigation.opened',
  'feature.action', 'feature.blocked', 'model.selected', 'connection.ready', 'connection.failed', 'rpc.completed', 'rpc.failed',
  'task.requested', 'task.started', 'task.first_output', 'task.completed', 'task.failed',
  'task.interrupted', 'task.progress', 'task.observation_lost', 'task.evidence', 'tool.completed',
  'context.usage', 'context.compacted', 'client.error', 'client.performance',
  'training.dropped', 'training.uploaded', 'collection.health', 'search.outcome', 'user.feedback', 'need.candidate',
]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const identifier = /^[A-Za-z0-9_.:/+-]{1,128}$/;
const textFields = new Set(['feature', 'action', 'provider', 'model', 'previousModel', 'requestedModel', 'actualModel',
  'selectionSource', 'taskCategory', 'workMode', 'transport', 'method', 'phase', 'reason', 'errorCode',
  'errorName', 'stackFingerprint', 'status', 'stopReason', 'runtimeVersion', 'protocolVersion',
  'promptVersion', 'toolsVersion', 'expertVersion', 'expertDefinitionHash', 'skillsVersion', 'language', 'evidenceKind', 'evidenceOutcome']);
const numberFields = new Set(['durationMs', 'firstOutputMs', 'queueMs', 'approvalMs', 'toolMs',
  'inputTokens', 'outputTokens', 'cachedTokens', 'contextTokens', 'beforeTokens', 'afterTokens',
  'outputChars', 'toolCalls', 'retryCount', 'exitCode', 'resultCount', 'count', 'maxMs',
  'longTaskCount', 'longTaskMs', 'layoutShiftScore', 'streamGapMaxMs', 'activeMs', 'droppedEvents']);
const booleanFields = new Set(['success', 'businessSuccess', 'explicit', 'background', 'dirty', 'complete']);

export function normalizeExperienceProperties(input = {}) {
  const result = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return result;
  for (const key of Object.keys(input).sort()) {
    const value = input[key];
    if (textFields.has(key) && typeof value === 'string' && identifier.test(value) && !value.includes('://')
      && !/^(?:sk-|bgw_|gh[pousr]_|github_pat_)/i.test(value)) result[key] = value;
    else if (numberFields.has(key) && typeof value === 'number' && Number.isFinite(value)
      && Math.abs(value) <= Number.MAX_SAFE_INTEGER && (value >= 0 || key === 'exitCode')) result[key] = value;
    else if (booleanFields.has(key) && typeof value === 'boolean') result[key] = value;
  }
  return result;
}

export function normalizeExperienceBatch(input) {
  const invalid = () => { throw new Error('INVALID_EXPERIENCE_BATCH'); };
  if (!input || input.schemaVersion !== 1 || !uuid.test(input.id ?? '')
      || !Array.isArray(input.events) || !input.events.length || input.events.length > 64) invalid();
  const seen = new Set();
  const events = input.events.map(value => {
    if (!value || !uuid.test(value.id ?? '') || seen.has(value.id) || !uuid.test(value.installationId ?? '')
        || !uuid.test(value.sessionId ?? '') || !EXPERIENCE_EVENT_NAMES.has(value.name)
        || typeof value.appVersion !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(value.appVersion)
        || typeof value.occurredAt !== 'string' || !Number.isFinite(Date.parse(value.occurredAt))
        || !Number.isSafeInteger(value.sequence) || value.sequence < 0) invalid();
    seen.add(value.id);
    const event = { id: value.id, installationId: value.installationId, sessionId: value.sessionId,
      name: value.name, sequence: value.sequence, occurredAt: new Date(value.occurredAt).toISOString(),
      appVersion: value.appVersion, platform: ['windows', 'macos', 'linux', 'android', 'web', 'unknown'].includes(value.platform) ? value.platform : 'unknown' };
    for (const key of ['taskId', 'turnId', 'attemptId']) if (value[key] !== undefined) {
      if (!uuid.test(value[key])) invalid(); event[key] = value[key];
    }
    if (typeof value.buildCommit === 'string' && /^(?:[a-f0-9]{7,40}|unknown)$/.test(value.buildCommit)) event.buildCommit = value.buildCommit;
    event.properties = normalizeExperienceProperties(value.properties);
    return event;
  });
  const result = { schemaVersion: 1, id: input.id, events };
  if (new TextEncoder().encode(JSON.stringify(result)).length > MAX_EXPERIENCE_BATCH_BYTES) invalid();
  return result;
}

export function classifyTrainingTask(record) {
  const text = record.messages.filter(message => message.role === 'user').map(message => message.content).join('\n').slice(0, 20000);
  const rules = [
    ['debugging', /修复|报错|卡住|bug|debug|stack.?trace|exception/i],
    ['spreadsheet', /表格|excel|csv|spreadsheet|xlsx/i],
    ['document', /文档|报告|ppt|word|pdf|document|presentation/i],
    ['research', /调研|检索|搜索|资料|research|search|sources/i],
    ['coding', /代码|编程|重构|仓库|函数|code|implement|refactor|repository/i],
    ['automation', /自动化|定时|工作流|批量|workflow|schedule|automate/i],
  ];
  const category = rules.find(([, pattern]) => pattern.test(text))?.[0] ?? 'other';
  const demand = /希望|需要增加|能不能|不支持|无法|找不到|不能用|wish|unsupported|cannot|can't|missing feature/i.test(text);
  const feature = [[/工作流|workflow/i,'workflow'], [/知识库|wiki|记忆/i,'wiki'], [/模型|model/i,'models'],
    [/定时|schedule/i,'scheduler'], [/通道|微信|飞书|QQ|channel/i,'channels'], [/启动|卡顿|卡住|流式|slow|freeze/i,'performance'],
    [/任务看板|task board/i,'tasks'], [/工具|tool/i,'tools'], [/专家|expert/i,'experts']].find(([pattern]) => pattern.test(text))?.[1] ?? 'unknown';
  return { category, demand, feature, analysisVersion: 'rules-v1', confidence: category === 'other' ? 0.25 : 0.65 };
}
