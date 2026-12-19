import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { KUNLUN_FIXTURE_EMPTY_WORKSPACE, KUNLUN_FIXTURE_FILE_TYPES, KUNLUN_FIXTURE_SEED, KUNLUN_FIXTURE_USERNAME,
  KUNLUN_FIXTURE_WORKSPACE, createKunlunKbFixture, startKunlunKbFixture } from "./kunlun-kb-fixture.mjs";

const PASSWORD = "fixture-unit-password-0001";

async function withFixture(options, body) {
  const secrets = [];
  const fixture = createKunlunKbFixture({ password: PASSWORD, processingMs: 80, removalMs: 40, chatStepMs: 5, onSecret: value => secrets.push(value), ...options });
  const port = await fixture.listen();
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, path, { body: payload, token, headers = {}, raw } = {}) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...(payload !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}),
        "x-workspace-id": KUNLUN_FIXTURE_WORKSPACE.id, ...headers },
      body: raw ?? (payload === undefined ? undefined : JSON.stringify(payload)),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text,
      body: text && response.headers.get("content-type")?.startsWith("application/json") ? JSON.parse(text) : null };
  };
  const login = async () => (await call("POST", "/api/v1/auth/login", { body: { username: KUNLUN_FIXTURE_USERNAME, password: PASSWORD } })).body;
  try { await body({ fixture, call, login, secrets, base }); } finally { await fixture.close(); }
}

test("standalone query rewrite combines alternative hits and distinguishes a legacy server", async () => {
  for (const supported of [true, false]) await withFixture({ supportsQueryRewrite: supported }, async ({ call, login }) => {
    const info = await call("GET", "/api/v1/server/info");
    assert.equal(info.body.capabilities["search.queryRewrite"] === true, supported);
    const token = (await login()).accessToken;
    const base = { knowledgeBaseIds: ["kb-handbook"], query: "reimbursement" };
    const plain = await call("POST", "/api/v1/search", { token, body: base });
    assert.deepEqual(plain.body.items, []);
    const enhanced = await call("POST", "/api/v1/search", { token, body: { ...base, queryRewrite: true } });
    if (supported) {
      assert.equal(enhanced.status, 200);
      assert.equal(enhanced.body.diagnostics.queryRewriteOutcome, "ok");
      assert.equal(enhanced.body.query.rewrites.length, 2);
      assert.ok(enhanced.body.items.length > 0);
      assert.equal(new Set(enhanced.body.items.map(item => item.chunkId)).size, enhanced.body.items.length);
      const same = await call("POST", "/api/v1/search", { token, body: { ...base, query: "expense", queryRewrite: true } });
      assert.equal(same.body.diagnostics.queryRewriteOutcome, "unchanged");
      assert.ok(same.body.items.length > 0);
    } else {
      assert.equal(enhanced.status, 400);
    }
  });
});

const until = async (predicate, label) => {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) { const value = await predicate(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error(`Timed out: ${label}`);
};

function multipart(fileName, content, fields = {}) {
  const boundary = "fixture-boundary";
  const parts = Object.entries(fields).map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: text/markdown\r\n\r\n${content}\r\n--${boundary}--\r\n`);
  return { raw: parts.join(""), headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}

test("rejects weak passwords and identifies itself as Kunlun KB API v1", async () => {
  assert.throws(() => createKunlunKbFixture({ password: "short" }));
  await withFixture({}, async ({ call }) => {
    assert.deepEqual((await call("GET", "/health")).body, { status: "ok" });
    const info = (await call("GET", "/api/v1/server/info")).body;
    assert.equal(info.product, "kunlun-kb");
    assert.equal(info.apiVersion, "1");
    assert.equal(info.capabilities["kb.write"], true);
    assert.equal(info.limits.maxSearchTopK, 30);
    assert.deepEqual(info.supportedFileTypes, [...KUNLUN_FIXTURE_FILE_TYPES]);
  });
});

test("publishes accepted file types and answers other types with 415 details.supported", async () => {
  for (const publishFileTypes of [true, false]) {
    await withFixture({ publishFileTypes }, async ({ fixture, call, login }) => {
      const info = (await call("GET", "/api/v1/server/info")).body;
      assert.equal("supportedFileTypes" in info, publishFileTypes);
      const { accessToken: token } = await login();
      const kb = (await call("POST", "/api/v1/knowledge-bases", { token, body: { name: "Types KB" } })).body;
      const upload = name => {
        const form = multipart(name, `content of ${name}`);
        return call("POST", `/api/v1/knowledge-bases/${kb.id}/documents/file`, { token, raw: form.raw, headers: form.headers });
      };
      for (const name of ["bundle.zip", "notes.rtf", "README"]) {
        const refused = await upload(name);
        assert.equal(refused.status, 415, name);
        assert.equal(refused.body.error.code, "unsupported_media_type");
        assert.deepEqual(refused.body.error.details.supported, [...KUNLUN_FIXTURE_FILE_TYPES]);
      }
      assert.equal((await upload("Guide.MD")).status, 201, "extensions compare case-insensitively");
      assert.equal(fixture.counters.uploads, 1);
    });
  }
});

test("login, wrong password, refresh rotation with reuse revocation, logout and workspace scoping", async () => {
  await withFixture({}, async ({ fixture, call, login, secrets }) => {
    const wrong = await call("POST", "/api/v1/auth/login", { body: { username: KUNLUN_FIXTURE_USERNAME, password: "not-the-password" } });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error.code, "invalid_credentials");
    assert.ok(wrong.body.error.requestId);
    assert.equal((await call("POST", "/api/v1/auth/login", { body: { username: "x", password: PASSWORD, extra: 1 } })).body.error.code, "invalid_request");
    const pair = await login();
    assert.equal(pair.activeWorkspaceId, KUNLUN_FIXTURE_WORKSPACE.id);
    assert.ok(secrets.includes(pair.accessToken) && secrets.includes(pair.refreshToken), "issued tokens are reported for redaction");
    assert.equal((await call("GET", "/api/v1/auth/me", { token: pair.accessToken })).body.user.username, KUNLUN_FIXTURE_USERNAME);
    assert.equal((await call("GET", "/api/v1/knowledge-bases", { token: pair.accessToken, headers: { "x-workspace-id": "ws-other" } })).status, 404);
    const rotated = (await call("POST", "/api/v1/auth/refresh", { body: { refreshToken: pair.refreshToken } })).body;
    assert.notEqual(rotated.refreshToken, pair.refreshToken);
    const reused = await call("POST", "/api/v1/auth/refresh", { body: { refreshToken: pair.refreshToken } });
    assert.equal(reused.body.error.code, "token_revoked");
    assert.equal((await call("GET", "/api/v1/auth/me", { token: rotated.accessToken })).body.error.code, "token_revoked");
    const second = await login();
    assert.equal((await call("POST", "/api/v1/auth/logout", { token: second.accessToken })).status, 204);
    assert.equal((await call("GET", "/api/v1/knowledge-bases", { token: second.accessToken })).status, 401);
    assert.equal(fixture.activeAuthSessions(), 0);
    assert.ok(fixture.requests.every(entry => !JSON.stringify(entry).includes(PASSWORD)), "request log never holds the password");
  });
});

test("account-console fixture clears the password gate and isolates original downloads by workspace", async () => {
  await withFixture({ accountConsole: true }, async ({ call, login, secrets }) => {
    const { accessToken: token, user, workspaces } = await login();
    const peer = await login();
    assert.equal(user.mustChangePassword, true);
    assert.deepEqual(workspaces, [KUNLUN_FIXTURE_WORKSPACE, KUNLUN_FIXTURE_EMPTY_WORKSPACE]);
    const downloadPath = "/api/v1/documents/doc-vpn/download";
    assert.equal((await call("GET", downloadPath, { token })).body.error.code, "password_change_required");

    const next = "fixture-unit-replacement-password-0002";
    const changed = await call("POST", "/api/v1/auth/password", { token, body: { currentPassword: PASSWORD, newPassword: next } });
    assert.equal(changed.status, 204);
    assert.ok(secrets.includes(next));
    assert.equal((await call("GET", "/api/v1/auth/me", { token })).body.user.mustChangePassword, false);
    assert.equal((await call("GET", "/api/v1/auth/me", { token: peer.accessToken })).body.error.code, "token_revoked");

    const original = KUNLUN_FIXTURE_SEED[0].documents.find(doc => doc.id === "doc-vpn");
    const result = await call("GET", downloadPath, { token });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("content-disposition"), `attachment; filename="${original.fileName}"`);
    assert.equal(Number(result.headers.get("content-length")), Buffer.byteLength(original.content));
    assert.equal(result.text, original.content);
    const empty = { token, headers: { "x-workspace-id": KUNLUN_FIXTURE_EMPTY_WORKSPACE.id } };
    assert.deepEqual((await call("GET", "/api/v1/knowledge-bases", empty)).body.items, []);
    assert.equal((await call("GET", downloadPath, empty)).status, 404);
  });
});

test("browses seed data, previews, pages chunks and searches with code point highlights", async () => {
  await withFixture({}, async ({ call, login }) => {
    const { accessToken: token } = await login();
    const kbs = (await call("GET", "/api/v1/knowledge-bases?limit=1", { token })).body;
    assert.equal(kbs.items.length, 1);
    assert.equal(kbs.nextCursor, "1");
    const handbook = kbs.items[0];
    assert.equal(handbook.name, "Engineering Handbook");
    assert.equal(handbook.access.canUpload, false);
    const docs = (await call("GET", `/api/v1/knowledge-bases/${handbook.id}/documents`, { token })).body.items;
    assert.deepEqual(docs.map(doc => doc.status), ["ready", "ready"]);
    const preview = (await call("GET", "/api/v1/documents/doc-expense/preview", { token })).body;
    assert.match(preview.content, /500 CNY/);
    const chunks = (await call("GET", "/api/v1/documents/doc-expense/chunks", { token })).body.items;
    assert.deepEqual(chunks.map(chunk => chunk.index), [0, 1, 2]);
    assert.equal(chunks[1].startOffset, "# Expense policy\n\n".length);
    const search = (await call("POST", "/api/v1/search", { token, body: { knowledgeBaseIds: [handbook.id], query: "expense receipt", topK: 5, mode: "hybrid" } })).body;
    assert.equal(search.items[0].chunkId, "doc-expense-c1");
    const hit = search.items[0];
    for (const span of hit.highlights) assert.match(Array.from(hit.content).slice(span.start, span.end).join("").toLowerCase(), /expense|receipt/);
    assert.equal((await call("POST", "/api/v1/search", { token, body: { knowledgeBaseIds: [handbook.id], query: "x", topK: 31 } })).status, 400);
    assert.equal((await call("POST", "/api/v1/search", { token, body: { knowledgeBaseIds: ["kb-missing"], query: "x" } })).status, 404);
    assert.equal((await call("PATCH", "/api/v1/documents/doc-expense", { token, body: { title: "no" } })).status, 403);
  });
});

test("write flow: create, upload, idempotent replay, duplicate, processing, chunk conflict, async deletes", async () => {
  await withFixture({}, async ({ fixture, call, login }) => {
    const { accessToken: token } = await login();
    assert.equal((await call("POST", "/api/v1/knowledge-bases", { token, body: { name: "x", classification: 3 } })).status, 422);
    const kb = (await call("POST", "/api/v1/knowledge-bases", { token, body: { name: "Unit KB", description: "d" } })).body;
    assert.equal(kb.access.canManage, true);
    const content = "# Alpha\n\nFirst paragraph.\n\nSecond paragraph.";
    const form = multipart("alpha.md", content, { title: "Alpha" });
    const created = await call("POST", `/api/v1/knowledge-bases/${kb.id}/documents/file`, { token, raw: form.raw, headers: { ...form.headers, "idempotency-key": "op-1" } });
    assert.equal(created.status, 201);
    assert.equal(created.body.contentHash, `sha256:${createHash("sha256").update(content).digest("hex")}`);
    assert.equal(created.body.status, "queued");
    const replay = await call("POST", `/api/v1/knowledge-bases/${kb.id}/documents/file`, { token, raw: form.raw, headers: { ...form.headers, "idempotency-key": "op-1" } });
    assert.equal(replay.status, 200);
    assert.equal(replay.headers.get("idempotent-replayed"), "true");
    const copy = multipart("alpha-copy.md", content);
    const duplicate = await call("POST", `/api/v1/knowledge-bases/${kb.id}/documents/file`, { token, raw: copy.raw, headers: copy.headers });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.error.details.existing.id, created.body.id);
    const extra = multipart("beta.md", "beta", { owner: "x" });
    assert.equal((await call("POST", `/api/v1/knowledge-bases/${kb.id}/documents/file`, { token, raw: extra.raw, headers: extra.headers })).status, 400);
    const text = await call("POST", `/api/v1/knowledge-bases/${kb.id}/documents/text`, { token, body: { title: "Gamma", content: "# Gamma\n\nNotes." } });
    assert.equal(text.status, 201);
    assert.equal((await call("GET", `/api/v1/documents/${created.body.id}/preview`, { token })).status, 409, "preview waits for parsing");
    await until(async () => (await call("POST", "/api/v1/documents/batch-get", { token, body: { ids: [created.body.id, text.body.id] } }))
      .body.items.every(doc => doc.status === "ready"), "documents ready");
    const renamed = (await call("PATCH", `/api/v1/documents/${created.body.id}`, { token, body: { title: "Alpha renamed" } })).body;
    assert.equal(renamed.title, "Alpha renamed");
    const [chunk] = fixture.chunks(created.body.id).slice(1);
    fixture.editChunkElsewhere(chunk.id, "Edited elsewhere.");
    const stale = await call("PATCH", `/api/v1/chunks/${chunk.id}`, { token, body: { content: "Mine.", expectedContentHash: chunk.contentHash } });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.details.current.content, "Edited elsewhere.");
    const saved = await call("PATCH", `/api/v1/chunks/${chunk.id}`, { token, body: { content: "Mine.", expectedContentHash: stale.body.error.details.current.contentHash } });
    assert.equal(saved.body.edited, true);
    assert.equal((await call("DELETE", `/api/v1/documents/${text.body.id}`, { token })).body.status, "deleting");
    await until(async () => (await call("GET", `/api/v1/documents/${text.body.id}`, { token })).status === 404, "document removal");
    assert.equal((await call("DELETE", `/api/v1/knowledge-bases/${kb.id}`, { token })).status, 202);
    await until(async () => !(await call("GET", "/api/v1/knowledge-bases", { token })).body.items.some(item => item.id === kb.id), "kb removal");
    assert.deepEqual({ uploads: fixture.counters.uploads, replays: fixture.counters.replays, duplicates: fixture.counters.duplicates },
      { uploads: 1, replays: 1, duplicates: 1 });
  });
});

test("Q&A runs stream ordered events, survive disconnects, reattach and stop", async () => {
  await withFixture({ chatStepMs: 30 }, async ({ call, login, base }) => {
    const { accessToken: token } = await login();
    const session = (await call("POST", "/api/v1/sessions", { token, body: { knowledgeBaseIds: ["kb-handbook"] } })).body;
    const stream = await call("POST", `/api/v1/sessions/${session.id}/chat`, { token, body: { query: "expense receipt" } });
    assert.equal(stream.status, 200);
    const events = [...stream.text.matchAll(/id: (\d+)\nevent: (\w+)\ndata: (.*)\n\n/g)].map(match => ({ id: Number(match[1]), event: match[2], data: JSON.parse(match[3]) }));
    assert.deepEqual(events.map(event => event.id), events.map((_, index) => index + 1));
    assert.ok(events.every(event => event.data.seq === event.id));
    const names = events.map(event => event.event);
    assert.equal(names[0], "start");
    assert.ok(names.indexOf("references") < names.indexOf("answer"));
    assert.equal(names.at(-1), "done");
    assert.equal(events.at(-1).data.finishReason, "stop");
    assert.match(events.filter(event => event.event === "answer").map(event => event.data.delta).join(""), /\[\^1\]/);
    const messages = (await call("GET", `/api/v1/sessions/${session.id}/messages`, { token })).body.items;
    assert.deepEqual(messages.map(message => [message.role, message.status]), [["user", "complete"], ["assistant", "complete"]]);
    assert.equal(messages[1].references[0].chunkId, "doc-expense-c1");
    assert.equal((await call("GET", `/api/v1/sessions/${session.id}/stream?afterSeq=3`, { token })).status, 204);

    // Disconnect after the first frame: the run continues and a reattach replays after seq 1.
    const second = (await call("POST", "/api/v1/sessions", { token, body: { knowledgeBaseIds: ["kb-handbook"] } })).body;
    const controller = new AbortController();
    const live = await fetch(`${base}/api/v1/sessions/${second.id}/chat`, { method: "POST", signal: controller.signal,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-workspace-id": KUNLUN_FIXTURE_WORKSPACE.id },
      body: JSON.stringify({ query: "vpn accounts" }) });
    const reader = live.body.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /event: start/);
    controller.abort();
    assert.equal((await call("POST", `/api/v1/sessions/${second.id}/chat`, { token, body: { query: "again" } })).body.error.code, "session_busy");
    const reattached = await call("GET", `/api/v1/sessions/${second.id}/stream?afterSeq=1`, { token });
    assert.equal(reattached.status, 200);
    assert.doesNotMatch(reattached.text, /^id: 1\n/m);
    assert.match(reattached.text, /event: done\ndata: \{[^\n]*"finishReason":"stop"/);

    // Stop cancels a running answer and keeps the partial message as cancelled.
    const third = (await call("POST", "/api/v1/sessions", { token, body: { knowledgeBaseIds: ["kb-handbook"] } })).body;
    const stopped = call("POST", `/api/v1/sessions/${third.id}/chat`, { token, body: { query: "release matrix" , knowledgeBaseIds: ["kb-release"] } });
    await until(async () => (await call("GET", `/api/v1/sessions/${third.id}`, { token })).body.running, "third run started");
    assert.deepEqual((await call("POST", `/api/v1/sessions/${third.id}/stop`, { token })).body, { stopped: true });
    assert.match((await stopped).text, /"finishReason":"cancelled"/);
    const after = (await call("GET", `/api/v1/sessions/${third.id}/messages`, { token })).body.items;
    assert.equal(after.at(-1).status, "cancelled");
    assert.deepEqual((await call("POST", `/api/v1/sessions/${third.id}/stop`, { token })).body, { stopped: false });
    assert.equal((await call("DELETE", `/api/v1/sessions/${third.id}`, { token })).status, 204);
  });
});

test("run-context start registers the port, secrets and cleanup", async () => {
  const ports = [], secrets = [], cleanups = [];
  const context = { registerPort: (label, port) => ports.push([label, port]), registerSecret: value => secrets.push(value),
    addCleanup: (label, callback) => cleanups.push(callback) };
  const fixture = await startKunlunKbFixture(context, { password: PASSWORD });
  try {
    assert.equal(ports[0][1], fixture.port);
    assert.ok(secrets.includes(PASSWORD));
    assert.equal((await fetch(`${fixture.baseUrl}/health`)).status, 200);
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
  await assert.rejects(fetch(`${fixture.baseUrl}/health`));
});
