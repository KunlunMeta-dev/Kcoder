import { createServer } from "node:http";
import { once } from "node:events";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { Readable } from 'node:stream';
import { nativeSourceReadEvidence, nativeSourceReadRange, nativeSourceRequestShape, nativeTextOutputShape, nativeTaskInputBindingEvidence } from "./native-source-read-evidence.mjs";

const MAX_FRAME_BYTES = 1024 * 1024;
const anthropicSseEvents = new Set([
  'message_start', 'content_block_start', 'content_block_delta', 'content_block_stop',
  'message_delta', 'message_stop', 'ping', 'error',
]);
const stopReasons = new Set(['end_turn', 'max_tokens', 'stop_sequence', 'pause_turn', 'tool_use', 'refusal',
  'stop', 'length', 'tool_calls', 'function_call', 'content_filter', 'model_context_window_exceeded']);
const stopReason = value => value == null ? null : stopReasons.has(value) ? value : 'other';
const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

export function liveModelRequestPath(endpoint, apiFormat) {
  const base = new URL(endpoint).pathname.replace(/\/+$/, "");
  const suffix = {
    anthropic_messages: "/v1/messages",
    openai_chat_completions: "/chat/completions",
    openai_responses: "/responses",
  }[apiFormat];
  if (!suffix) throw Error("Unsupported protected model API format");
  return apiFormat !== "anthropic_messages" && base.endsWith(suffix)
    ? base
    : base + suffix;
}

// For providers that emit one JSON object per data line. The space is optional.
export function modelEventFromDataLine(line) {
  if (!line.startsWith("data:")) return null;
  const value = line.slice(5).trim();
  if (!value.startsWith("{")) return null;
  try { return JSON.parse(value); } catch { return null; }
}

// Keep the wire format of a synthetic meeting submission, never the plan,
// edit text, provider field names or model-generated identifiers.
function planShape(fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return 'unknown';
  const edit = ['baseVersion', 'edits', 'clearActions'].some(key => Object.hasOwn(fields, key));
  const full = ['markdown', 'conclusion', 'actions', 'decisionCoverage'].some(key => Object.hasOwn(fields, key));
  return edit ? (full ? 'mixed' : 'edits') : (full ? 'full' : 'unknown');
}

// Match the Native member stream's progress rule. Heartbeats, empty text,
// message headers and accounting metadata cannot keep a stalled request alive.
function anthropicProgress(frame) {
  const nonempty = value => typeof value === 'string' && value.length > 0;
  function blockHasContent(block) {
    switch (block?.type) {
      case 'text': return nonempty(block.text);
      case 'thinking': return nonempty(block.thinking) || nonempty(block.signature);
      case 'redacted_thinking': return nonempty(block.data);
      case 'tool_use': return nonempty(block.id) || nonempty(block.name) ||
        (block.input !== null && typeof block.input === 'object' && Object.keys(block.input).length > 0);
      default: return false;
    }
  }
  if (frame.type === 'message_start')
    return Array.isArray(frame.message?.content) && frame.message.content.some(blockHasContent);
  if (frame.type === 'content_block_start') return blockHasContent(frame.content_block);
  if (frame.type !== 'content_block_delta') return false;
  switch (frame.delta?.type) {
    case 'text_delta': return nonempty(frame.delta.text);
    case 'thinking_delta': return nonempty(frame.delta.thinking);
    case 'signature_delta': return nonempty(frame.delta.signature);
    case 'input_json_delta': return nonempty(frame.delta.partial_json);
    default: return false;
  }
}

async function untilAborted(signal, action) {
  signal.throwIfAborted();
  let cancel;
  const cancelled = new Promise((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    return await Promise.race([cancelled, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return action();
    })]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

// Transparent real-provider transport observer. Never stores headers or request content.
export async function startLiveModelObserver(
  context,
  endpoint,
  maxRequests = 160,
  options = {},
) {
  const upstream = new URL(endpoint);
  if (
    !["http:", "https:"].includes(upstream.protocol) ||
    upstream.username ||
    upstream.password ||
    upstream.search ||
    upstream.hash
  )
    throw Error("Invalid model endpoint");
  const observations = [];
  const idleMs = options.anthropicProgressTimeoutMs;
  const requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 0x7fffffff) {
    throw Error('Invalid real model request deadline');
  }
  if (idleMs !== undefined && (!Number.isSafeInteger(idleMs) || idleMs < 1 ||
      !Number.isSafeInteger(options.requestTimeoutMs) || idleMs >= options.requestTimeoutMs)) {
    throw Error('Stream progress timeout needs a longer explicit request deadline');
  }
  const upstreamHeaders = options.upstreamHeaders ?? {};
  for (const [name,value] of Object.entries(upstreamHeaders)) {
    if (!['x-api-key','authorization'].includes(name) || typeof value !== 'string' || /[\r\n]/.test(value)) throw Error('Invalid protected upstream credential header');
    context.registerSecret(value);
    if (name === 'authorization' && /^Bearer /i.test(value)) context.registerSecret(value.slice(7));
  }
  const protectedForward = Object.keys(upstreamHeaders).length > 0;
  const allowedPaths = new Set(options.allowedPaths ?? []);
  if (protectedForward && (!allowedPaths.size || [...allowedPaths].some(path => {
    if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) return true;
    const target = new URL(path, upstream.origin);
    return target.origin !== upstream.origin || target.pathname !== path || target.search || target.hash;
  }))) throw Error("Protected upstream credentials require exact allowed request paths");
  const forwardToken = protectedForward ? randomBytes(32).toString("hex") : undefined;
  if (forwardToken) context.registerSecret(forwardToken);
  const matchesToken = value => typeof value === "string" &&
    Buffer.byteLength(value) === Buffer.byteLength(forwardToken) &&
    timingSafeEqual(Buffer.from(value), Buffer.from(forwardToken));
  const controllers = new Set();
  const handlers = new Set();
  let requests = 0;
  let stopped = false;
  let stopping;
  async function observeRequest(request, response) {
    if (stopped) {
      request.resume();
      response.writeHead(503, { 'cache-control': 'no-store' });
      response.end('Model observer stopping');
      return;
    }
    if (protectedForward) {
      const credentials = [request.headers["x-api-key"], request.headers.authorization?.replace(/^Bearer /i, "")]
        .filter(value => value !== undefined);
      const authorized = credentials.length > 0 && credentials.every(matchesToken);
      if (!authorized || !allowedPaths.has(request.url) || !["POST", "HEAD"].includes(request.method)) {
        request.resume();
        response.writeHead(authorized ? 403 : 401, { "cache-control": "no-store" });
        response.end("Model transport request rejected");
        return;
      }
      // Provider warmup stays local and cannot bypass the inference request budget.
      if (request.method === "HEAD") {
        request.resume();
        response.writeHead(204, { "cache-control": "no-store" });
        response.end();
        return;
      }
    }
    const abort = new AbortController();
    controllers.add(abort);
    const started = performance.now();
    let timeoutReason;
    const cancel = () => abort.abort();
    request.once("aborted", cancel);
    response.once("close", cancel);
    response.once("error", cancel);
    const expire = reason => {
      if (abort.signal.aborted) return;
      timeoutReason = reason;
      abort.abort();
    };
    const timer = setTimeout(expire, requestTimeoutMs, 'request_timeout');
    const idleTimer = idleMs === undefined ? undefined : setTimeout(expire, idleMs, 'progress_timeout');
    let lastProgress = started;
    const record = {
      request: 0,
      status: null,
      stopReason: null,
      inputUsage: null,
      outputUsage: null,
      tools: [],
    };
    const exposedTools = new Set();
    let observeSummary;
    try {
      record.request = request.method === "POST" ? ++requests : requests;
      if (requests > maxRequests)
        throw Error("Live model request budget exceeded");
      for (const value of [
        request.headers["x-api-key"],
        request.headers.authorization?.replace(/^Bearer /i, ""),
      ])
        if (value) context.registerSecret(value);
      const chunks = [];
      let size = 0;
      const cancelUpload = () => request.destroy();
      abort.signal.throwIfAborted();
      abort.signal.addEventListener('abort', cancelUpload, { once: true });
      try {
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) throw Error("Model request too large");
          chunks.push(chunk);
        }
      } finally {
        abort.signal.removeEventListener('abort', cancelUpload);
      }
      abort.signal.throwIfAborted();
      if (request.method === "POST") {
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { throw Error("Invalid real model request JSON"); }
        record.model = typeof body.model === 'string' && /^[a-z0-9_.+@:/-]{1,160}$/i.test(body.model)
          ? body.model : null;
        if (options.observeGroupPlan === true) {
          const plan = body.tools?.find(tool => tool.name === 'SubmitPlan');
          if (plan) record.planSchema = planShape(plan.input_schema?.properties);
        }
        if (idleTimer) {
          const blocks = typeof body.system === 'string' ? [body.system] :
            Array.isArray(body.system) ? body.system.map(block => block?.text) : [];
          record.itemSummary = blocks.some(value => typeof value === 'string' && value.includes('Write the speaker’s chat bubble'));
          record.minutes = blocks.some(value => typeof value === 'string' && value.includes('keep its minutes for the human'));
          record.thinkingDisabled = body.thinking?.type === 'disabled';
          record.thinkingChars = 0;
          record.visibleChars = 0;
        }
        const tools = (body.tools ?? []).map(tool => tool.function?.name ?? tool.name).filter(name => typeof name === "string");
        for (const name of tools) exposedTools.add(name);
        const metadata = { model: record.model, bodyBytes: size,
          outputTokenLimit: body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens,
          exposedToolNames: tools };
        if (options.syntheticMemoryMarkers) {
          const system = JSON.stringify(body.system ?? '');
          const messages = JSON.stringify(body.messages ?? []);
          const markers = options.syntheticMemoryMarkers;
          if (!Array.isArray(markers) || markers.length !== 2 ||
              markers.some(value => !/^QA[A-Z][0-9a-f]{12}$/.test(value))) {
            throw Error('Expected two synthetic memory probes');
          }
          record.memoryProbe = metadata.memoryProbe = {
            system: markers.map(value => system.split(value).length - 1),
            transcript: markers.map(value => messages.split(value).length - 1),
          };
        }
        if (options.compactionProbe === true) {
          const text = JSON.stringify(body.messages ?? []);
          const system = typeof body.system === "string" ? [body.system] :
            Array.isArray(body.system) ? body.system.map(block => block?.text) : [];
          record.historyShape = {
            archive: text.includes('archive-0642 batch=') || text.includes('归档巡检 0642') || text.includes('KCODER_PUBLIC_GUIDE_BODY_V1'),
            summary: system.some(block => typeof block === "string" && block.startsWith("You are an isolated conversation summarizer.")),
            sessionEnd: text.includes('Summarize this just-finished KCoder session for long-term memory.'),
            followUp: text.includes('然后只调用一次 Read 读取当前目录的 evidence.txt'),
            fileWitness: text.includes('COMPACTED_READ_'),
          };
        }
        if (options.observeKnowledgeTool === true) {
          const definition = (body.tools ?? []).map(tool => tool.function ?? tool)
            .find(tool => tool.name === 'LocalKnowledgeSearch');
          const description = definition?.description ?? '';
          metadata.knowledgeSourceHints = {
            selectedServer: /selected/i.test(description) && /server|team/i.test(description),
            personalWiki: /personal[^.]{0,50}\bwiki\b/i.test(description),
          };
        }
        if (options.nativeSourceReadEvidence === true) {
          metadata.sourceReads = nativeSourceReadEvidence(body);
          record.sourceReads = metadata.sourceReads;
          record.requestShape = nativeSourceRequestShape(body);
        }
        if (options.nativeTaskInputBinding) {
          metadata.taskInputBinding = nativeTaskInputBindingEvidence(body, options.nativeTaskInputBinding());
          record.taskInputBinding = metadata.taskInputBinding;
        }
        record.requestBodyBytes = size;
        record.outputTokenLimit = Number.isSafeInteger(metadata.outputTokenLimit) ? metadata.outputTokenLimit : null;
        record.exposedToolCount = tools.length;
        // This callback receives only shape/budget metadata, never headers or prompts.
        const admission = options.beforeForward
          ? await untilAborted(abort.signal, () => options.beforeForward(metadata, abort.signal)) : undefined;
        if (admission !== undefined) record.admission = admission;
      }
      abort.signal.throwIfAborted();
      const headers = {};
      for (const [key, value] of Object.entries(request.headers))
        if (
          !(protectedForward && ["authorization", "x-api-key", "cookie", "proxy-authorization"].includes(key)) &&
          ![
            "host",
            "connection",
            "content-length",
            "transfer-encoding",
            "accept-encoding",
          ].includes(key) &&
          typeof value === "string"
        )
          headers[key] = value;
      if (!request.url?.startsWith("/") || request.url.startsWith("//"))
        throw Error("Invalid relative provider path");
      const target = new URL(request.url, upstream.origin);
      if (target.origin !== upstream.origin)
        throw Error("Provider origin changed");
      Object.assign(headers, upstreamHeaders);
      if (record.historyShape?.summary) {
        const start = performance.now();
        const metrics = record.summaryStream = {
          firstTextMs: null, openingTagMs: null, terminalMs: null,
          visibleBytes: 0, beforeTagBytes: null,
        };
        const tag = "<summary>";
        // Retain only the suffix needed for a tag split across SSE frames.
        let carry = "";
        const observeText = value => {
          if (typeof value !== "string" || !value) return;
          metrics.firstTextMs ??= Math.round(performance.now() - start);
          metrics.visibleBytes += Buffer.byteLength(value);
          if (metrics.openingTagMs !== null) return;
          const joined = carry + value;
          const index = joined.indexOf(tag);
          if (index >= 0) {
            metrics.openingTagMs = Math.round(performance.now() - start);
            metrics.beforeTagBytes = metrics.visibleBytes - Buffer.byteLength(joined.slice(index));
            carry = "";
          } else {
            carry = joined.slice(1 - tag.length);
          }
        };
        observeSummary = frame => {
          if (frame.type === "content_block_start") observeText(frame.content_block?.text);
          if (frame.type === "content_block_delta") observeText(frame.delta?.text);
          if (frame.type === "message") for (const block of frame.content ?? []) observeText(block.text);
          if (record.anthropicMessageStop || (frame.type === 'message' && record.stopReason)) {
            metrics.terminalMs ??= Math.round(performance.now() - start);
          }
        };
      }
      const remote = await untilAborted(abort.signal, () => fetch(target, {
        method: request.method,
        headers,
        body: request.method === "POST" ? Buffer.concat(chunks) : undefined,
        signal: abort.signal,
        redirect: "error",
      }));
      record.status = remote.status;
      response.writeHead(remote.status, {
        "content-type":
          remote.headers.get("content-type") || "application/octet-stream",
        "cache-control": "no-store",
      });
      const tools = new Map();
      const captureTools = () => {
        record.tools = [...tools.values()].map((tool) => {
          const name = exposedTools.has(tool.name) ? tool.name : null;
          let valid = true, input;
          try {
            input = JSON.parse(tool.text);
          } catch {
            valid = false;
          }
          return {
            name,
            chars: tool.text.length,
            valid,
            ...(record.planSchema && name === 'SubmitPlan' ? { planInput: planShape(input) } : {}),
            ...(options.nativeSourceReadEvidence === true && name ? { sourceRange: nativeSourceReadRange(name, tool.text) } : {}),
          };
        });
      };
      // Responses repeats finished calls in its final output array. Keep a single
      // snapshot per call and use the same name/argument redaction as other APIs.
      const observeResponseItem = (item, index) => {
        if (item?.type !== 'function_call' || (item.status && item.status !== 'completed')) return;
        const id = item.call_id || item.id || index;
        tools.set(id, { name: item.name, text: typeof item.arguments === 'string' ? item.arguments : '' });
      };
      if (options.nativeSourceReadEvidence === true) record.textOutput = nativeTextOutputShape(null, null);
      const inspectFrame = (frame, event) => {
          if (target.pathname.endsWith('/responses')) {
            const type = frame.type ?? event;
            if (type === 'response.output_item.done') observeResponseItem(frame.item, frame.output_index);
            if (type === 'response.completed' || frame.object === 'response' && frame.status === 'completed') {
              const completed = frame.response ?? frame;
              if (Array.isArray(completed.output)) completed.output.forEach(observeResponseItem);
              record.inputUsage = tokenCount(completed.usage?.input_tokens);
              record.outputUsage = tokenCount(completed.usage?.output_tokens);
              captureTools();
            }
          }
          if (idleTimer) {
            const blocks = frame.type === 'message_start'
              ? frame.message?.content
              : frame.type === 'message'
                ? frame.content
                : [frame.content_block ?? frame.delta];
            if (Array.isArray(blocks)) for (const block of blocks) {
              if (typeof block?.thinking === 'string') record.thinkingChars += block.thinking.length;
              if (typeof block?.text === 'string') record.visibleChars += block.text.length;
            }
          }
          if (idleTimer && !abort.signal.aborted && anthropicProgress(frame)) {
            const now = performance.now();
            record.firstProgressMs ??= Math.round(now - started);
            record.maxProgressGapMs = Math.max(record.maxProgressGapMs ?? 0, Math.round(now - lastProgress));
            record.progressEvents = (record.progressEvents ?? 0) + 1;
            lastProgress = now;
            idleTimer.refresh();
          }
          if (options.nativeSourceReadEvidence === true)
            record.textOutput = nativeTextOutputShape(record.textOutput, frame);
          if (
            frame.type === "content_block_start" &&
            frame.content_block?.type === "tool_use"
          )
            tools.set(frame.index, {
              name: frame.content_block.name,
              text: Object.keys(frame.content_block.input || {}).length
                ? JSON.stringify(frame.content_block.input)
                : "",
            });
          if (
            frame.type === "content_block_delta" &&
            frame.delta?.type === "input_json_delta"
          ) {
            const tool = tools.get(frame.index);
            if (tool) tool.text += frame.delta.partial_json;
          }
          for (const choice of frame.choices ?? []) {
            for (const [index, call] of (choice.delta?.tool_calls ?? choice.message?.tool_calls ?? []).entries()) {
              const key = call.index ?? index;
              if (!tools.has(key))
                tools.set(key, { name: "", text: "" });
              const tool = tools.get(key);
              if (call.function?.name) tool.name = call.function.name;
              if (call.function?.arguments)
                tool.text += call.function.arguments;
            }
            if (choice.finish_reason) record.stopReason = stopReason(choice.finish_reason);
          }
          if (frame.usage) {
            record.inputUsage = tokenCount(frame.usage.prompt_tokens) ?? record.inputUsage;
            record.outputUsage =
              tokenCount(frame.usage.completion_tokens) ?? record.outputUsage;
          }
          if (frame.type === "message_start")
            record.inputUsage = tokenCount(frame.message?.usage?.input_tokens);
          if (frame.type === "message_delta") {
            record.stopReason = stopReason(frame.delta?.stop_reason) ?? record.stopReason;
            record.outputUsage = tokenCount(frame.usage?.output_tokens) ?? record.outputUsage;
          }
        if (frame.type === "message") {
          record.stopReason = stopReason(frame.stop_reason) ?? record.stopReason;
          record.inputUsage = tokenCount(frame.usage?.input_tokens) ?? record.inputUsage;
          record.outputUsage = tokenCount(frame.usage?.output_tokens) ?? record.outputUsage;
          for (const [index, block] of (frame.content ?? []).entries()) {
            if (block.type === "tool_use") tools.set(index, { name: block.name, text: JSON.stringify(block.input ?? {}) });
          }
        }
        observeSummary?.(frame);
        // The consumer may close immediately after a protocol-level completion.
        if (record.stopReason && tools.size) captureTools();
      };
      const contentType = remote.headers.get("content-type") || "";
      const sse = contentType.includes("text/event-stream");
      const json = contentType.includes("application/json") || contentType.split(';')[0].endsWith('+json');
      const anthropicStream = sse && target.pathname.endsWith('/v1/messages');
      const observationEnded = () => anthropicStream && (record.anthropicMessageStop || record.providerStreamError);
      let pending = "";
      const decoder = new TextDecoder('utf-8', { fatal: anthropicStream });
      let eventName = '';
      let eventBytes = 0;
      const eventData = [];
      const inspectLine = line => {
        if (observationEnded()) return;
        if (Buffer.byteLength(line) > MAX_FRAME_BYTES) throw Error('Model observation line exceeds its byte budget');
        if (line === 'event' || line.startsWith('event:')) eventName = line.slice(6).replace(/^ /, '');
        else if (line === 'data' || line.startsWith('data:')) {
          const value = line.slice(5).replace(/^ /, '');
          eventBytes += Buffer.byteLength(value) + 1;
          if (eventBytes > MAX_FRAME_BYTES) throw Error('Model observation frame exceeds its byte budget');
          eventData.push(value);
        } else if (!line) {
          const frame = modelEventFromDataLine('data:' + eventData.join('\n'));
          const type = eventName || 'message';
          // A blank line dispatches only accumulated data. Once Native would
          // stop at an invalid event or provider error, later frames cannot
          // supply completion evidence for this attempt.
          if (anthropicStream && eventData.length && (!anthropicSseEvents.has(type) || frame?.type !== type)) {
            record.providerProtocolError = 'invalid_event';
            record.providerStreamError = true;
          } else if (frame) {
            if (anthropicStream && type === 'message_stop') record.anthropicMessageStop = true;
            if (frame.type === 'error') record.providerStreamError = true;
            inspectFrame(frame, type);
          }
          eventName = '';
          eventBytes = 0;
          eventData.length = 0;
        }
      };
      const inspectSse = (chunk, eof = false) => {
        if (observationEnded()) return;
        let text;
        try {
          text = decoder.decode(chunk, { stream: !eof });
        } catch (error) {
          if (!anthropicStream) throw error;
          record.providerProtocolError = 'invalid_utf8';
          record.providerStreamError = true;
          return;
        }
        pending += text;
        const trailingCr = !eof && pending.endsWith('\r');
        const lines = (trailingCr ? pending.slice(0, -1) : pending).split(/\r\n|[\r\n]/);
        pending = lines.pop() + (trailingCr ? '\r' : '');
        for (const line of lines) inspectLine(line);
        if (observationEnded()) pending = '';
        else if (Buffer.byteLength(pending) > MAX_FRAME_BYTES) throw Error('Model observation line exceeds its byte budget');
        // Some chat-completions endpoints close after a final JSON data line.
        // Observe that line without changing the bytes sent to the client.
        // Anthropic events still require their explicit blank-line delimiter.
        if (eof && !anthropicStream && target.pathname.endsWith('/chat/completions')) {
          if (pending) inspectLine(pending);
          if (eventData.length) inspectLine('');
        }
      };
      // Keep the local read abortable even if the underlying fetch body is
      // still waiting for a provider that never closes its stream.
      const transfer = remote.body ? Readable.fromWeb(remote.body, { signal: abort.signal }) : [];
      for await (const chunk of transfer) {
        if (sse) inspectSse(chunk);
        else if (json) {
          pending += decoder.decode(chunk, { stream: true });
          if (Buffer.byteLength(pending) > MAX_FRAME_BYTES) throw Error('Model observation frame exceeds its byte budget');
        }
        if (!response.write(chunk)) await once(response, "drain", { signal: abort.signal });
      }
      if (sse) inspectSse(undefined, true);
      else if (json) {
        pending += decoder.decode();
        if (pending.trim()) inspectFrame(JSON.parse(pending));
      }
      captureTools();
      if (request.method === "POST") observations.push(record);
      response.end();
    } catch (error) {
      record.error = ['AbortError', 'TypeError', 'SyntaxError'].includes(error?.name) ? error.name : 'Error';
      if (options.observeTiming && abort.signal.aborted) {
        record.cancelReason = timeoutReason ?? (stopped ? "observer_shutdown" : "downstream_closed");
      }
      if (request.method === "POST") observations.push(record);
      abort.abort();
      if (response.headersSent || response.destroyed) response.destroy();
      else { response.writeHead(error?.name === "AbortError" ? 504 : 502); response.end("Model transport failed"); }
    } finally {
      if (options.observeTiming) record.elapsedMs = Math.round(performance.now() - started);
      if (idleTimer) {
        clearTimeout(idleTimer);
        record.maxProgressGapMs = Math.max(record.maxProgressGapMs ?? 0, Math.round(performance.now() - lastProgress));
      }
      request.removeListener("aborted", cancel);
      response.removeListener("close", cancel);
      response.removeListener("error", cancel);
      clearTimeout(timer);
      controllers.delete(abort);
    }
  }
  const server = createServer((request, response) => {
    const handler = observeRequest(request, response);
    handlers.add(handler);
    void handler.then(() => handlers.delete(handler), () => {
      handlers.delete(handler);
      response.destroy();
    });
  });
  const stop = () => stopping ??= (async () => {
    stopped = true;
    for (const abort of controllers) abort.abort();
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
    await Promise.allSettled(handlers);
  })();
  context.addCleanup("stop owned real model observer", stop);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  context.registerPort("real-model-observer", port);
  return {
    endpoint: `http://127.0.0.1:${port}${upstream.pathname.replace(/\/+$/, "")}`,
    forwardToken,
    observations,
    stop,
  };
}
