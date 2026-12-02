import assert from "node:assert/strict";
import test from "node:test";
import { KNOWLEDGE_HUB_ANSWER_MARKER, KNOWLEDGE_HUB_READY_MARKER, planKnowledgeHubStep, startKnowledgeHubModelFixture } from "./knowledge-hub-model.mjs";

const tools = [{ type: "function", function: { name: "local_knowledge_search", parameters: {} } }];
const handle = "kh1:conn-1:ws-e2e:kb-handbook:doc-expense:doc-expense-c1";

test("calls local_knowledge_search only when offered and asked, then cites the returned handle", () => {
  assert.deepEqual(planKnowledgeHubStep({ messages: [{ role: "user", content: "hello" }], tools }).text, KNOWLEDGE_HUB_READY_MARKER);
  assert.equal(planKnowledgeHubStep({ messages: [{ role: "user", content: "KH_E2E_ASK expense" }] }).kind, "ask-without-tool");
  const call = planKnowledgeHubStep({ messages: [{ role: "user", content: [{ type: "text", text: "KH_E2E_ASK  expense\nreceipt" }] }], tools });
  assert.deepEqual(call.tool, { name: "local_knowledge_search", input: { action: "search", query: "expense receipt", limit: 3 } });
  const answer = planKnowledgeHubStep({ messages: [{ role: "tool", content: `<knowledge_server_result>${handle}. ${handle}</knowledge_server_result>` }], tools });
  assert.equal(answer.handles, 1);
  assert.ok(answer.text.startsWith(KNOWLEDGE_HUB_ANSWER_MARKER) && answer.text.includes(handle));
  assert.equal(planKnowledgeHubStep({ messages: [{ role: "tool", content: "error: unavailable" }], tools }).kind, "answer-without-handles");
});

test("serves streamed tool calls and closes with the run context", async () => {
  const cleanups = [];
  const model = await startKnowledgeHubModelFixture({ registerPort() {}, addCleanup: (label, callback) => cleanups.push(callback) });
  try {
    const response = await fetch(`${model.baseUrl}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ stream: true, tools, messages: [{ role: "user", content: "KH_E2E_ASK expense" }] }) });
    const text = await response.text();
    assert.match(text, /"tool_calls":\[\{"index":0/);
    assert.match(text, /"finish_reason":"tool_calls"/);
    assert.match(text, /data: \[DONE\]/);
    assert.deepEqual(model.observations.map(item => [item.kind, item.knowledgeServerOffered]), [["tool", true]]);
  } finally {
    for (const cleanup of cleanups) await cleanup();
  }
});
