import { createServer } from "node:http";

// Deterministic OpenAI-compatible provider for the Knowledge Hub session flow. Its fixed tool
// choice only drives the real local_knowledge_search tool/protocol/UI round trip; it proves nothing
// about how a real model selects tools or uses retrieved text.

export const KNOWLEDGE_HUB_ASK_MARKER = "KH_E2E_ASK";
export const KNOWLEDGE_HUB_ANSWER_MARKER = "KH_E2E_ANSWER";
export const KNOWLEDGE_HUB_READY_MARKER = "KH_E2E_READY";
export const KNOWLEDGE_HUB_REUSE_MARKER = "KH_E2E_REUSE";
const HANDLE = /kh2:[A-Za-z0-9_-]{38}|kh1:(?:[A-Za-z0-9._-]{1,128}:){4}[A-Za-z0-9._-]{1,128}/g;
const REQUEST_BUDGET = 40;

const textOf = content => typeof content === "string" ? content
  : Array.isArray(content) ? content.map(part => typeof part?.text === "string" ? part.text : "").join("") : "";

/** Decide the next fixed step for one Chat Completions request body. */
export function planKnowledgeHubStep(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const offered = (body?.tools ?? []).some(tool => (tool?.function?.name ?? tool?.name) === "local_knowledge_search");
  const last = messages.at(-1);
  if (last?.role === "tool") {
    // A sentence-ending dot is not part of a handle.
    const handles = [...new Set((textOf(last.content).match(HANDLE) ?? []).map(handle => handle.replace(/\.+$/, "")))];
    if (!handles.length) return { kind: "answer-without-handles", offered, text: `${KNOWLEDGE_HUB_ANSWER_MARKER}: the knowledge server returned no citable result.` };
    return { kind: "answer", offered, handles: handles.length,
      text: `${KNOWLEDGE_HUB_ANSWER_MARKER}: expenses above 500 CNY need a receipt ${handles[0]}` };
  }
  const userText = last?.role === "user" ? textOf(last.content) : "";
  if (userText.includes(KNOWLEDGE_HUB_REUSE_MARKER)) {
    const result = messages.findLast(message => message.role === "tool" && textOf(message.content).includes('"tool":"local_knowledge_search"'));
    const handle = textOf(result?.content).match(HANDLE)?.[0]?.replace(/\.+$/, "");
    return { kind: "reuse", offered, text: `${KNOWLEDGE_HUB_REUSE_MARKER}: ${handle ?? "no earlier citation"}` };
  }
  const ask = userText.indexOf(KNOWLEDGE_HUB_ASK_MARKER);
  if (offered && ask >= 0) {
    const query = userText.slice(ask + KNOWLEDGE_HUB_ASK_MARKER.length).replace(/\s+/g, " ").trim().slice(0, 200) || "expense";
    return { kind: "tool", offered, tool: { name: "local_knowledge_search", input: { action: "search", query, limit: 3 } } };
  }
  return { kind: ask >= 0 ? "ask-without-tool" : "ready", offered, text: KNOWLEDGE_HUB_READY_MARKER };
}

export async function startKnowledgeHubModelFixture(context) {
  const observations = [];
  const active = new Set();
  let sequence = 0;
  const server = createServer((request, response) => {
    const handler = (async () => {
      if (request.method === "HEAD") { response.writeHead(200); response.end(); return; }
      if (request.method === "GET" && /\/models$/.test(new URL(request.url, "http://model.invalid").pathname)) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "kh-e2e-model", object: "model" }] }));
        return;
      }
      if (request.method !== "POST") { response.writeHead(404); response.end(); return; }
      const chunks = []; let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) throw new Error("Knowledge Hub model fixture request too large");
        chunks.push(chunk);
      }
      if (++sequence > REQUEST_BUDGET) throw new Error("Knowledge Hub model fixture request budget exceeded");
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const step = planKnowledgeHubStep(body);
      observations.push({ sequence, kind: step.kind, knowledgeServerOffered: step.offered, handles: step.handles ?? 0, stream: body.stream !== false });
      const id = `kh-e2e-${sequence}`;
      const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 };
      if (body.stream === false) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ id, object: "chat.completion", choices: [{ index: 0, finish_reason: "stop",
          message: { role: "assistant", content: step.text ?? KNOWLEDGE_HUB_READY_MARKER } }], usage }));
        return;
      }
      const delta = step.tool
        ? { role: "assistant", tool_calls: [{ index: 0, id: `kh-e2e-call-${sequence}`, type: "function",
          function: { name: step.tool.name, arguments: JSON.stringify(step.tool.input) } }] }
        : { role: "assistant", content: step.text };
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      for (const frame of [
        { id, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] },
        { id, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: step.tool ? "tool_calls" : "stop" }], usage },
      ]) response.write(`data: ${JSON.stringify(frame)}\n\n`);
      response.end("data: [DONE]\n\n");
    })().catch(error => {
      observations.push({ sequence, kind: "error", message: error.message });
      if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Knowledge Hub model fixture rejected the request" } }));
    });
    active.add(handler);
    void handler.finally(() => active.delete(handler));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  context.registerPort("knowledge-hub-model", port);
  context.addCleanup("close Knowledge Hub model fixture", async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await Promise.allSettled([...active]);
    await closed;
  });
  return { baseUrl: `http://127.0.0.1:${port}/v1`, observations, get requestCount() { return sequence; } };
}
