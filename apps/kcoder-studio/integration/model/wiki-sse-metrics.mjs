import { StringDecoder } from 'node:string_decoder';
import { Transform } from 'node:stream';

const NUMERIC_USAGE = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const STOP_REASONS = new Set(['end_turn', 'max_tokens', 'length', 'max_output_tokens', 'stop_sequence', 'tool_use', 'pause_turn', 'refusal', 'model_context_window_exceeded']);
const MAX_LINE = 1024 * 1024;
const nonnegative = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

export function wireMetrics(request) {
  const configuredThinking = request.thinking;
  const type = configuredThinking?.type;
  const effort = request.output_config?.effort;
  return {
    requestedOutputTokens: nonnegative(request.max_tokens),
    thinkingType: configuredThinking === undefined ? 'absent' : ['enabled', 'disabled', 'adaptive'].includes(type) ? type : 'other',
    thinkingBudgetTokens: nonnegative(configuredThinking?.budget_tokens),
    adaptiveEffort: EFFORTS.has(effort) ? effort : effort === undefined ? null : 'other',
  };
}

export function wikiSseMetrics(metrics) {
  Object.assign(metrics, {
    sseStop: false, stopReason: null, usage: {}, usageDeltaSeen: false,
    toolUses: 0, textFrames: 0, textBytes: 0, thinkingFrames: 0, thinkingBytes: 0,
    redactedThinkingFrames: 0, malformedSseEvents: 0,
    dataFieldsWithSpace: 0, dataFieldsWithoutSpace: 0,
  });
  const decoder = new StringDecoder('utf8');
  let line = '';
  let eventName = '';
  let data = '';
  let rejected = false;
  let previousWasCr = false;
  const begin = performance.now();
  function recordUsage(usage) {
    for (const key of NUMERIC_USAGE) {
      const count = nonnegative(usage?.[key]);
      if (count !== null) metrics.usage[key] = Math.max(metrics.usage[key] ?? 0, count);
    }
  }
  function block(type, value) {
    if (typeof value !== 'string') return;
    metrics[`${type}Frames`]++;
    metrics[`${type}Bytes`] += Buffer.byteLength(value);
  }
  function event() {
    const body = data;
    const name = eventName || 'message';
    const invalid = rejected;
    eventName = '';
    data = '';
    rejected = false;
    if (invalid) { metrics.malformedSseEvents++; return; }
    if (!body) return;
    let frame;
    try { frame = JSON.parse(body); }
    catch { metrics.malformedSseEvents++; return; }
    if (!frame || frame.type !== name) { metrics.malformedSseEvents++; return; }
    switch (frame.type) {
      case 'message_start': recordUsage(frame.message?.usage); break;
      case 'message_delta': {
        if (frame.usage) metrics.usageDeltaSeen = true;
        recordUsage(frame.usage);
        const reason = frame.delta?.stop_reason;
        if (typeof reason === 'string') metrics.stopReason = STOP_REASONS.has(reason) ? reason : 'other';
        break;
      }
      case 'message_stop':
        metrics.sseStop = true;
        metrics.sseStopMs = Math.round(performance.now() - begin);
        break;
      case 'content_block_start': {
        const content = frame.content_block;
        if (content?.type === 'tool_use') metrics.toolUses++;
        if (content?.type === 'redacted_thinking') metrics.redactedThinkingFrames++;
        if (content?.type === 'text') block('text', content.text);
        if (content?.type === 'thinking') block('thinking', content.thinking);
        break;
      }
      case 'content_block_delta':
        if (frame.delta?.type === 'text_delta') block('text', frame.delta.text);
        if (frame.delta?.type === 'thinking_delta') block('thinking', frame.delta.thinking);
        break;
    }
  }
  function acceptLine() {
    const value = line;
    line = '';
    if (value === '') { event(); return; }
    if (rejected || value.startsWith(':')) return;
    const colon = value.indexOf(':');
    const field = colon < 0 ? value : value.slice(0, colon);
    const raw = colon < 0 ? '' : value.slice(colon + 1);
    const spaced = raw.startsWith(' ');
    const fieldValue = spaced ? raw.slice(1) : raw;
    if (field === 'event') eventName = fieldValue;
    if (field === 'data') {
      metrics[spaced ? 'dataFieldsWithSpace' : 'dataFieldsWithoutSpace']++;
      if (data.length + fieldValue.length + 1 > MAX_LINE) rejected = true;
      else data += fieldValue + '\n';
    }
  }
  function consume(input) {
    for (const character of input) {
      if (character === '\n' && previousWasCr) {
        previousWasCr = false;
        continue;
      }
      previousWasCr = character === '\r';
      if (character === '\r' || character === '\n') {
        acceptLine();
      } else if (line.length <= MAX_LINE) {
        line += character;
        if (line.length > MAX_LINE) rejected = true;
      }
    }
  }
  return new Transform({
    transform(chunk, _encoding, done) {
      consume(decoder.write(chunk));
      done(null, chunk);
    },
    flush(done) {
      consume(decoder.end());
      // HTTP EOF does not dispatch an SSE event without its blank line.
      done();
    },
  });
}
