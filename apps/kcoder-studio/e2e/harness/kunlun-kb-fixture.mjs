import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

// Deterministic loopback stand-in for the Kunlun KB HTTP API v1 subset that KCoder's
// Knowledge Hub uses (/root/cyx/kunlun-kb docs/api.md: identity, auth, knowledge bases,
// documents, chunks, search, Q&A sessions with SSE). It holds fixed sample data in memory,
// never touches the network and never calls a model. Assertions made against it prove
// KCoder's protocol, UI and recovery behavior, not retrieval or answer quality.

export const KUNLUN_FIXTURE_USERNAME = "kh-e2e";
export const KUNLUN_FIXTURE_WORKSPACE = Object.freeze({ id: "ws-e2e", name: "E2E Workspace", role: "editor", implicit: false });
export const KUNLUN_FIXTURE_EMPTY_WORKSPACE = Object.freeze({ id: "ws-empty", name: "Empty E2E Workspace", role: "viewer", implicit: false });
const SEED_TIME = "2026-11-30T08:00:00.000Z";
const CLEARANCE = 1;
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024 + 64 * 1024;
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const CLASSIFICATION_LEVELS = [
  { level: 0, key: "public", label: "Public" },
  { level: 1, key: "internal", label: "Internal" },
  { level: 2, key: "confidential", label: "Confidential" },
  { level: 3, key: "secret", label: "Secret" },
];
/** Text types a Kunlun KB server without docreader accepts (sorted, lowercase, no dots). */
export const KUNLUN_FIXTURE_FILE_TYPES = Object.freeze(["csv", "htm", "html", "json", "markdown", "md", "txt"]);
const KB_FIELDS = ["name", "description", "classification", "departmentId", "memberAccess", "headAccess",
  "embeddingModelId", "chatModelId", "rerankModelId", "vlm", "chunking", "retrieval", "qa"];

function mergeKbSettings(current, patch) {
  for (const key of Object.keys(current)) {
    if (!Object.hasOwn(patch, key)) continue;
    const value = current[key];
    if (value && typeof value === "object" && !Array.isArray(value))
      mergeKbSettings(value, patch[key]);
    else current[key] = patch[key];
  }
}

/** Fixed sample knowledge bases. Content paragraphs become chunks in order. */
export const KUNLUN_FIXTURE_SEED = Object.freeze([
  {
    id: "kb-handbook", name: "Engineering Handbook", description: "Fixed E2E sample knowledge base.",
    documents: [
      { id: "doc-expense", title: "Expense policy", sourceType: "text", content:
        "# Expense policy\n\nExpenses above 500 CNY need a receipt and approval from the department head.\n\nSubmit expense reports within 30 days of the purchase." },
      { id: "doc-vpn", title: "VPN guide", sourceType: "file", fileName: "vpn-guide.md", content:
        "# VPN guide\n\nIT opens VPN accounts on the first working day.\n\nVPN accounts are closed on the last working day." },
    ],
  },
  {
    id: "kb-release", name: "Release Checklist", description: "Second fixed sample knowledge base.",
    documents: [
      { id: "doc-release", title: "Release steps", sourceType: "text", content:
        "# Release steps\n\nTag the release only after the full matrix passes." },
    ],
  },
]);

const sha256 = value => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const codePoints = text => Array.from(text);
const now = () => new Date().toISOString();

/**
 * Create the fake server without starting it. `password` is the only accepted password for
 * `KUNLUN_FIXTURE_USERNAME`; `onSecret` receives every issued token and replacement password.
 * Uploads accept `supportedFileTypes`; `publishFileTypes: false` omits the list from
 * `server/info` like an older server (415 still carries `details.supported`).
 * `accountConsole` starts a password reset and adds an empty read-only workspace.
 */
export function createKunlunKbFixture({ password, onSecret = () => {}, processingMs = 1200, removalMs = 400,
  chatStepMs = 120, maxUploadBytes = MAX_UPLOAD_BYTES, supportedFileTypes = KUNLUN_FIXTURE_FILE_TYPES,
  publishFileTypes = true, supportsQueryRewrite = true, uuidChunks = false, accountConsole = false } = {}) {
  if (typeof password !== "string" || password.length < 12) throw new Error("Kunlun fixture requires an owned password of at least 12 characters");
  let accountPassword = password;
  let mustChangePassword = accountConsole;
  const workspaces = accountConsole ? [KUNLUN_FIXTURE_WORKSPACE, KUNLUN_FIXTURE_EMPTY_WORKSPACE] : [KUNLUN_FIXTURE_WORKSPACE];
  const state = {
    sequence: 0, kbs: new Map(), docs: new Map(), chunks: new Map(), sessions: new Map(), runs: new Map(),
    authSessions: new Map(), access: new Map(), idempotency: new Map(), requests: [],
    counters: { loginFailures: 0, logins: 0, refreshes: 0, logouts: 0, uploads: 0, replays: 0, duplicates: 0, chunkConflicts: 0, chats: 0 },
  };
  const active = new Set();
  const nextId = prefix => `${prefix}-${String(++state.sequence).padStart(4, "0")}`;

  for (const kb of KUNLUN_FIXTURE_SEED) {
    state.kbs.set(kb.id, { id: kb.id, name: kb.name, description: kb.description, classification: 0, status: "active",
      seeded: true, createdAt: SEED_TIME, updatedAt: SEED_TIME, goneAt: null });
    for (const doc of kb.documents) {
      addDocument({ ...doc, kbId: kb.id, createdAt: SEED_TIME, readyAt: 0 });
    }
  }

  function addDocument({ id, kbId, title, sourceType, fileName = null, sourceUrl = null, content, createdAt = now(),
    readyAt = Date.now() + processingMs, failure = null, classification = 0 }) {
    const bytes = Buffer.byteLength(content);
    const doc = { id: id || nextId("doc"), kbId, title, sourceType, fileName, sourceUrl, content, bytes,
      fileType: fileName?.split(".").pop() ?? null, mimeType: fileName ? "text/markdown" : null,
      contentHash: sha256(content), classification, createdAt, updatedAt: createdAt, queuedUntil: readyAt ? Date.now() + Math.min(300, processingMs / 4) : 0,
      readyAt, failure, cancelled: false, deletingAt: null, goneAt: null, attempts: 1, chunkIds: [] };
    state.docs.set(doc.id, doc);
    if (!readyAt) materializeChunks(doc);
    return doc;
  }

  function materializeChunks(doc) {
    if (doc.chunkIds.length) return;
    let from = 0;
    doc.content.split(/\n{2,}/).filter(paragraph => paragraph.trim()).forEach((paragraph, index) => {
      const at = doc.content.indexOf(paragraph, from);
      from = at + paragraph.length;
      const start = codePoints(doc.content.slice(0, at)).length;
      const chunk = { id: uuidChunks ? randomUUID() : `${doc.id}-c${index}`, docId: doc.id, index, content: paragraph, contentHash: sha256(paragraph),
        startOffset: start, endOffset: start + codePoints(paragraph).length, enabled: true, edited: false,
        createdAt: doc.createdAt, updatedAt: doc.createdAt };
      state.chunks.set(chunk.id, chunk);
      doc.chunkIds.push(chunk.id);
    });
  }

  function docStatus(doc) {
    const time = Date.now();
    if (doc.goneAt !== null && time >= doc.goneAt) return "gone";
    if (doc.deletingAt !== null) return "deleting";
    if (doc.failure) return "failed";
    if (doc.cancelled) return "cancelled";
    if (time < doc.queuedUntil) return "queued";
    if (doc.readyAt && time < doc.readyAt) return "processing";
    materializeChunks(doc);
    return "ready";
  }
  const kbStatus = kb => kb.goneAt !== null && Date.now() >= kb.goneAt ? "gone" : kb.status;
  const liveKb = id => { const kb = state.kbs.get(id); return kb && kbStatus(kb) !== "gone" ? kb : null; };
  const liveDoc = id => { const doc = state.docs.get(id); return doc && docStatus(doc) !== "gone" && liveKb(doc.kbId) ? doc : null; };
  const kbAccess = kb => kb.seeded
    ? { role: "viewer", canRead: true, canUpload: false, canEdit: false, canManage: false, via: ["department_member"] }
    : { role: "manager", canRead: true, canUpload: true, canEdit: true, canManage: true, via: ["creator"] };
  const docsOf = kbId => [...state.docs.values()].filter(doc => doc.kbId === kbId && docStatus(doc) !== "gone");

  function kbJson(kb) {
    const docs = docsOf(kb.id);
    const statuses = docs.map(docStatus);
    return {
      id: kb.id, workspaceId: KUNLUN_FIXTURE_WORKSPACE.id, name: kb.name, description: kb.description, status: kbStatus(kb),
      classification: kb.classification, departmentId: null, memberAccess: "viewer", headAccess: "viewer",
      embeddingModelId: "fixture-embedding", embeddingLocked: !kb.seeded && docs.length > 0, chatModelId: "fixture-chat", rerankModelId: null,
      vlm: { enabled: false, modelId: null },
      chunking: { strategy: "auto", chunkSize: 512, chunkOverlap: 64, separators: ["\n\n", "\n"], parentChild: { enabled: false, parentChunkSize: 2048, childChunkSize: 384 } },
      retrieval: { mode: "hybrid", topK: 10, vectorThreshold: 0.15, keywordThreshold: 0, vectorWeight: 0.6, keywordWeight: 0.4,
        rerank: { enabled: false, topK: 8, threshold: 0.2 }, mmr: { enabled: false, lambda: 0.7 }, queryRewrite: false },
      qa: { systemPrompt: null, temperature: 0.3, maxContextChunks: 8, noMatchReply: null },
      ...kb.settings,
      stats: { documentCount: docs.length, chunkCount: docs.reduce((sum, doc) => sum + doc.chunkIds.length, 0),
        processingCount: statuses.filter(status => ["queued", "processing"].includes(status)).length,
        failedCount: statuses.filter(status => status === "failed").length, storageBytes: docs.reduce((sum, doc) => sum + doc.bytes, 0) },
      access: kbAccess(kb), createdBy: "u-kh-e2e", createdAt: kb.createdAt, updatedAt: kb.updatedAt,
    };
  }

  function docJson(doc) {
    const status = docStatus(doc);
    return {
      id: doc.id, knowledgeBaseId: doc.kbId, workspaceId: KUNLUN_FIXTURE_WORKSPACE.id, title: doc.title, sourceType: doc.sourceType,
      fileName: doc.fileName, fileType: doc.fileType, mimeType: doc.mimeType, fileSize: doc.sourceType === "url" ? null : doc.bytes,
      sourceUrl: doc.sourceUrl, contentHash: doc.contentHash, classification: doc.classification, status,
      stage: status === "processing" ? "embedding" : null, progress: status === "ready" ? 100 : status === "processing" ? 50 : 0,
      error: doc.failure, chunkCount: status === "ready" ? doc.chunkIds.length : 0, attempts: doc.attempts,
      createdBy: "u-kh-e2e", createdAt: doc.createdAt, updatedAt: doc.updatedAt, processedAt: status === "ready" ? doc.updatedAt : null,
    };
  }

  function chunkJson(chunk) {
    const doc = state.docs.get(chunk.docId);
    const kb = state.kbs.get(doc.kbId);
    return {
      id: chunk.id, documentId: doc.id, knowledgeBaseId: kb.id, documentTitle: doc.title, knowledgeBaseName: kb.name,
      index: chunk.index, type: "text", parentId: null, content: chunk.content, contentHash: chunk.contentHash,
      startOffset: chunk.startOffset, endOffset: chunk.endOffset, sourceLocator: { kind: "text" },
      classification: doc.classification, enabled: chunk.enabled, edited: chunk.edited, createdAt: chunk.createdAt, updatedAt: chunk.updatedAt,
    };
  }

  /** Lexical, deterministic retrieval: chunks ranked by the share of query terms they contain. */
  function search(query, kbIds, { topK = 10, docIds = [] } = {}) {
    const terms = [...new Set(String(query).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])].filter(term => codePoints(term).length > 1);
    if (!terms.length) return [];
    const hits = [];
    for (const kbId of kbIds) for (const doc of docsOf(kbId)) {
      if (docStatus(doc) !== "ready" || (docIds.length && !docIds.includes(doc.id))) continue;
      for (const chunkId of doc.chunkIds) {
        const chunk = state.chunks.get(chunkId);
        if (!chunk.enabled) continue;
        const lower = chunk.content.toLowerCase();
        const matched = terms.filter(term => lower.includes(term));
        if (!matched.length) continue;
        const highlights = matched.map(term => {
          const at = lower.indexOf(term);
          const start = codePoints(lower.slice(0, at)).length;
          return { start, end: start + codePoints(term).length };
        }).sort((a, b) => a.start - b.start);
        const score = Math.round((matched.length / terms.length) * 0.9 * 1000) / 1000;
        hits.push({ chunk, doc, score, highlights });
      }
    }
    hits.sort((a, b) => b.score - a.score || a.chunk.id.localeCompare(b.chunk.id));
    return hits.slice(0, topK);
  }

  function hitJson({ chunk, doc, score, highlights }) {
    const json = chunkJson(chunk);
    const content = codePoints(chunk.content);
    const from = Math.max(0, (highlights[0]?.start ?? 0) - 40);
    const snippet = content.slice(from, from + 240).join("");
    return {
      chunkId: chunk.id, documentId: doc.id, knowledgeBaseId: doc.kbId, documentTitle: json.documentTitle,
      knowledgeBaseName: json.knowledgeBaseName, index: chunk.index, content: chunk.content, parentContent: null, score,
      scores: { vector: score, keyword: score * 10, fused: score }, matchType: "hybrid",
      startOffset: chunk.startOffset, endOffset: chunk.endOffset, sourceLocator: { kind: "text" }, highlights,
      snippet: { text: snippet, highlights: highlights.map(span => ({ start: span.start - from, end: span.end - from }))
        .filter(span => span.start >= 0 && span.end <= codePoints(snippet).length) },
    };
  }

  function referenceJson(hit, index) {
    return {
      index, handle: `chunk://${index}`, chunkId: hit.chunk.id, documentId: hit.doc.id, knowledgeBaseId: hit.doc.kbId,
      documentTitle: hit.doc.title, knowledgeBaseName: state.kbs.get(hit.doc.kbId).name, chunkIndex: hit.chunk.index,
      excerpt: hit.chunk.content.slice(0, 400), score: hit.score, startOffset: hit.chunk.startOffset,
      endOffset: hit.chunk.endOffset, sourceLocator: { kind: "text" }, available: true,
    };
  }

  // Authentication -----------------------------------------------------------------------
  const user = () => ({ id: "u-kh-e2e", username: KUNLUN_FIXTURE_USERNAME, email: "kh-e2e@example.invalid", displayName: "KH E2E",
    role: "user", clearance: CLEARANCE, disabled: false, defaultWorkspaceId: KUNLUN_FIXTURE_WORKSPACE.id, createdAt: SEED_TIME,
    updatedAt: SEED_TIME, lastLoginAt: null, lockedUntil: null, mustChangePassword });
  function tokenPair(sessionId) {
    const session = state.authSessions.get(sessionId);
    if (session.refresh) session.rotated.add(session.refresh);
    const access = `fixture-access-${randomBytes(12).toString("hex")}`;
    session.refresh = `kr1.fixture-${randomBytes(12).toString("hex")}`;
    onSecret(access); onSecret(session.refresh);
    state.access.set(access, sessionId);
    return { tokenType: "Bearer", accessToken: access, expiresIn: 900, refreshToken: session.refresh, refreshExpiresIn: 604800,
      sessionId, user: user(), workspaces, activeWorkspaceId: KUNLUN_FIXTURE_WORKSPACE.id };
  }

  // HTTP plumbing ------------------------------------------------------------------------
  const reply = (status, body, headers = {}) => ({ status, body, headers });
  const fail = (status, code, details) => reply(status, { error: { code, message: `fixture ${code}`, ...(details ? { details } : {}) } });
  const page = (items, query) => {
    const limit = Math.min(100, Math.max(1, Number(query.get("limit")) || 20));
    const start = Number(query.get("cursor")) || 0;
    const next = start + limit < items.length ? String(start + limit) : null;
    return reply(200, { items: items.slice(start, start + limit), nextCursor: next });
  };
  const unknownFields = (body, allowed) => Object.keys(body ?? {}).filter(key => !allowed.includes(key));
  const rejectUnknown = (body, allowed) => {
    const extra = unknownFields(body, allowed);
    return extra.length ? fail(400, "invalid_request", { fields: Object.fromEntries(extra.map(key => [key, "unknown field"])) }) : null;
  };

  async function readBody(request, limit) {
    const chunks = []; let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > limit) return null;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  function parseMultipart(contentType, raw) {
    const boundary = /boundary=([^;]+)/.exec(contentType || "")?.[1]?.trim().replace(/^"|"$/g, "");
    if (!boundary) return null;
    const delimiter = Buffer.from(`--${boundary}`);
    const fields = {}; let file = null;
    let position = raw.indexOf(delimiter);
    while (position >= 0) {
      position += delimiter.length;
      if (raw.subarray(position, position + 2).toString() === "--") break;
      position += 2;
      const headerEnd = raw.indexOf("\r\n\r\n", position);
      if (headerEnd < 0) return null;
      const headers = raw.subarray(position, headerEnd).toString("utf8");
      const next = raw.indexOf(Buffer.concat([Buffer.from("\r\n"), delimiter]), headerEnd + 4);
      if (next < 0) return null;
      const body = raw.subarray(headerEnd + 4, next);
      const name = /name="([^"]*)"/.exec(headers)?.[1];
      if (name === "file") file = { fileName: /filename="([^"]*)"/.exec(headers)?.[1] || "upload", bytes: body };
      else if (name) fields[name] = body.toString("utf8");
      position = next + 2;
    }
    return { fields, file };
  }

  // Q&A runs -----------------------------------------------------------------------------
  function startRun(session, query, kbIds, docIds) {
    state.counters.chats += 1;
    const hits = search(query, kbIds, { topK: 3, docIds });
    const references = hits.map((hit, index) => referenceJson(hit, index + 1));
    const userMessage = { id: nextId("msg"), sessionId: session.id, role: "user", content: query, references: [], status: "complete",
      error: null, usage: null, createdAt: now() };
    const assistant = { id: nextId("msg"), sessionId: session.id, role: "assistant", content: "", references, status: "streaming",
      error: null, usage: null, createdAt: now() };
    session.messages.push(userMessage, assistant);
    const run = { id: nextId("run"), session, assistant, events: [], listeners: new Set(), done: false, timer: null };
    const answer = references.length
      ? `${references[0].excerpt} [^1]${references[1] ? ` See also [^2].` : ""}`
      : "No relevant content was found in the selected knowledge bases.";
    const pieces = answer.match(/.{1,24}(\s|$)|.+/gsu) || [answer];
    const steps = [
      ["start", { runId: run.id, sessionId: session.id, userMessageId: userMessage.id, assistantMessageId: assistant.id }],
      ["progress", { stage: "retrieving" }],
      ...(references.length ? [["references", { references }]] : []),
      ["progress", { stage: "generating" }],
      ["thinking", { delta: "Reading the retrieved passages." }],
      ...pieces.map(delta => ["answer", { delta }]),
      ...(session.title ? [] : [["title", { title: query.slice(0, 40) }]]),
    ];
    const finish = reason => {
      if (run.done) return;
      clearTimeout(run.timer);
      assistant.status = reason === "cancelled" ? "cancelled" : "complete";
      assistant.usage = { promptTokens: 40, completionTokens: codePoints(assistant.content).length };
      emit("done", { messageId: assistant.id, finishReason: reason, usage: assistant.usage });
      run.done = true;
      session.running = false; session.updatedAt = now(); session.lastMessageAt = session.updatedAt;
      for (const listener of run.listeners) listener.end();
      run.listeners.clear();
      state.runs.delete(session.id);
    };
    const emit = (event, data) => {
      const frame = { seq: run.events.length + 1, event, data: { ...data, seq: run.events.length + 1 } };
      run.events.push(frame);
      if (event === "answer") assistant.content += data.delta;
      if (event === "title") session.title = data.title;
      for (const listener of run.listeners) writeFrame(listener, frame);
    };
    const advance = () => {
      const step = steps.shift();
      if (!step) return finish(references.length ? "stop" : "no_match");
      emit(...step);
      run.timer = setTimeout(advance, chatStepMs);
    };
    run.stop = () => finish("cancelled");
    session.running = true;
    state.runs.set(session.id, run);
    advance();
    return run;
  }
  const writeFrame = (response, frame) => response.write(`id: ${frame.seq}\nevent: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`);
  function attach(response, run, afterSeq) {
    response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
    for (const frame of run.events.filter(frame => frame.seq > afterSeq)) writeFrame(response, frame);
    if (run.done) { response.end(); return; }
    run.listeners.add(response);
    // Disconnecting never stops the run; only the stop endpoint does.
    response.once("close", () => run.listeners.delete(response));
  }
  const sessionJson = session => ({ id: session.id, workspaceId: KUNLUN_FIXTURE_WORKSPACE.id, title: session.title, knowledgeBaseIds: session.kbIds,
    chatModelId: null, running: session.running, createdAt: session.createdAt, updatedAt: session.updatedAt, lastMessageAt: session.lastMessageAt });

  // Routing ------------------------------------------------------------------------------
  function readableKbs(ids) {
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 20) return { error: fail(400, "invalid_request", { fields: { knowledgeBaseIds: "1-20 required" } }) };
    for (const id of ids) if (!liveKb(id)) return { error: fail(404, "not_found") };
    return { ids };
  }

  async function route(request, response, url, json, raw) {
    const method = request.method;
    const path = url.pathname;
    if (method === "GET" && path === "/health") return reply(200, { status: "ok" });
    if (method === "GET" && path === "/api/v1/server/info") return reply(200, {
      product: "kunlun-kb", version: "0.1.0-fixture", apiVersion: "1", serverTime: now(),
      auth: { methods: ["password"], registration: false, usernameKinds: ["username", "email"] },
      capabilities: { "kb.read": true, "kb.write": true, "doc.read": true, "doc.upload": true, "doc.manage": true, "doc.preview": true,
        "doc.cancel": true, "chunk.read": true, "chunk.write": true, "chunk.revisions": false, search: true, ...(supportsQueryRewrite ? { "search.queryRewrite": true } : {}), chat: true,
        "chat.resume": true, sessions: true, models: false, workspaces: true, departments: false, acl: true, classification: true,
        faq: false, tag: false, wiki: false, share: false, org: false },
      classificationLevels: CLASSIFICATION_LEVELS,
      limits: { maxUploadBytes, maxSearchTopK: 30, maxPageSize: 100, maxBatchIds: 100 },
      ...(publishFileTypes ? { supportedFileTypes: [...supportedFileTypes] } : {}),
    });
    if (method === "POST" && path === "/api/v1/auth/login") {
      const invalid = rejectUnknown(json, ["username", "password"]); if (invalid) return invalid;
      const name = String(json?.username ?? "").toLowerCase();
      if ((name !== KUNLUN_FIXTURE_USERNAME && name !== "kh-e2e@example.invalid") || json?.password !== accountPassword) {
        state.counters.loginFailures += 1;
        return fail(401, "invalid_credentials");
      }
      state.counters.logins += 1;
      const sessionId = nextId("auth");
      state.authSessions.set(sessionId, { refresh: null, rotated: new Set(), revoked: false });
      return reply(200, tokenPair(sessionId));
    }
    if (method === "POST" && path === "/api/v1/auth/refresh") {
      state.counters.refreshes += 1;
      const token = json?.refreshToken;
      for (const [sessionId, session] of state.authSessions) {
        if (session.revoked) continue;
        if (session.refresh === token) return reply(200, tokenPair(sessionId));
        if (session.rotated.has(token)) { session.revoked = true; return fail(401, "token_revoked"); }
      }
      return fail(401, "token_invalid");
    }
    const bearer = /^Bearer (.+)$/.exec(request.headers.authorization || "")?.[1];
    const sessionId = bearer && state.access.get(bearer);
    if (!sessionId) return fail(401, "token_invalid");
    if (state.authSessions.get(sessionId).revoked) return fail(401, "token_revoked");
    if (method === "POST" && path === "/api/v1/auth/logout") {
      state.counters.logouts += 1;
      state.authSessions.get(sessionId).revoked = true;
      return reply(204, null);
    }
    if (method === "GET" && path === "/api/v1/auth/me") return reply(200, {
      user: user(), workspaces, activeWorkspaceId: KUNLUN_FIXTURE_WORKSPACE.id, sessionId,
      departments: [], primaryDepartment: null, headOf: [],
    });
    if (accountConsole && method === "POST" && path === "/api/v1/auth/password") {
      const invalid = rejectUnknown(json, ["currentPassword", "newPassword"]); if (invalid) return invalid;
      if (json.currentPassword !== accountPassword) return fail(403, "forbidden");
      const next = json.newPassword;
      const length = typeof next === "string" ? codePoints(next).length : 0;
      if (length < 10 || length > 128 || next.toLowerCase() === KUNLUN_FIXTURE_USERNAME) return fail(400, "invalid_request");
      onSecret(next);
      accountPassword = next;
      mustChangePassword = false;
      for (const [id, session] of state.authSessions) if (id !== sessionId) session.revoked = true;
      return reply(204, null);
    }
    if (mustChangePassword) return fail(403, "password_change_required");
    const workspace = request.headers["x-workspace-id"] ?? KUNLUN_FIXTURE_WORKSPACE.id;
    if (accountConsole && workspace === KUNLUN_FIXTURE_EMPTY_WORKSPACE.id && method === "GET" && path === "/api/v1/knowledge-bases") {
      return page([], url.searchParams);
    }
    if (workspace !== KUNLUN_FIXTURE_WORKSPACE.id) return fail(404, "not_found");
    const segments = path.replace(/^\/api\/v1\//, "").split("/").map(decodeURIComponent);
    const [head, id, leaf, kind] = segments;
    const query = url.searchParams;

    if (head === "knowledge-bases") {
      if (method === "GET" && segments.length === 1) {
        const q = (query.get("q") || "").toLowerCase();
        return page([...state.kbs.values()].filter(kb => kbStatus(kb) !== "gone" && kb.name.toLowerCase().includes(q))
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).map(kbJson), query);
      }
      if (method === "POST" && segments.length === 1) {
        const invalid = rejectUnknown(json, KB_FIELDS); if (invalid) return invalid;
        const name = typeof json?.name === "string" ? json.name.trim() : "";
        if (!name || name.length > 128) return fail(400, "invalid_request", { fields: { name: "required" } });
        const classification = json.classification ?? 0;
        if (!Number.isInteger(classification) || classification < 0 || classification > CLEARANCE) return fail(422, "classification_invalid");
        const time = now();
        const kb = { id: nextId("kb"), name, description: typeof json.description === "string" ? json.description : "", classification,
          status: "active", seeded: false, createdAt: time, updatedAt: time, goneAt: null };
        const { chunking, retrieval, qa } = kbJson(kb);
        kb.settings = { chunking, retrieval, qa };
        mergeKbSettings(kb.settings, json);
        state.kbs.set(kb.id, kb);
        return reply(201, kbJson(kb));
      }
      const kb = liveKb(id);
      if (!kb) return fail(404, "not_found");
      if (segments.length === 2) {
        if (method === "GET") return reply(200, kbJson(kb));
        if (!kbAccess(kb).canManage) return fail(403, "forbidden");
        if (kb.status === "deleting") return fail(409, "conflict");
        if (method === "PATCH") {
          const invalid = rejectUnknown(json, KB_FIELDS); if (invalid) return invalid;
          if (json.classification !== undefined && (!Number.isInteger(json.classification) || json.classification > CLEARANCE)) return fail(422, "classification_invalid");
          for (const field of ["name", "description", "classification"]) if (json[field] !== undefined && json[field] !== null) kb[field] = json[field];
          const { chunking, retrieval, qa } = kbJson(kb);
          kb.settings = { chunking, retrieval, qa };
          mergeKbSettings(kb.settings, json);
          kb.updatedAt = now();
          return reply(200, kbJson(kb));
        }
        if (method === "DELETE") {
          kb.status = "deleting"; kb.goneAt = Date.now() + removalMs; kb.updatedAt = now();
          return reply(202, kbJson(kb));
        }
      }
      if (leaf === "documents" && segments.length === 3 && method === "GET") {
        const q = (query.get("q") || "").toLowerCase();
        const status = query.get("status");
        return page(docsOf(kb.id).filter(doc => doc.title.toLowerCase().includes(q) && (!status || docStatus(doc) === status))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)).map(docJson), query);
      }
      if (leaf === "documents" && segments.length === 4 && method === "POST") {
        if (!kbAccess(kb).canUpload) return fail(403, "forbidden");
        if (kb.status === "deleting") return fail(409, "conflict");
        return createDocument(request, kb, kind, json, raw);
      }
      return fail(404, "not_found");
    }
    if (head === "documents") {
      if (method === "POST" && id === "batch-get" && segments.length === 2) {
        const invalid = rejectUnknown(json, ["ids"]); if (invalid) return invalid;
        if (!Array.isArray(json.ids) || json.ids.length > 100) return fail(400, "invalid_request", { fields: { ids: "1-100 IDs" } });
        return reply(200, { items: json.ids.map(liveDoc).filter(Boolean).map(docJson) });
      }
      const doc = liveDoc(id);
      if (!doc) return fail(404, "not_found");
      const editable = kbAccess(state.kbs.get(doc.kbId)).canEdit;
      if (segments.length === 2 && method === "GET") return reply(200, docJson(doc));
      if (accountConsole && segments.length === 3 && method === "GET" && leaf === "download") {
        const bytes = Buffer.from(doc.content, "utf8");
        const filename = (doc.fileName ?? "document.md").replace(/[^\w.-]/g, "_");
        return reply(200, bytes, { "content-type": doc.mimeType ?? "text/markdown",
          "content-disposition": `attachment; filename="${filename}"`, "content-length": bytes.length });
      }
      if (segments.length === 2 && method === "PATCH") {
        if (!editable) return fail(403, "forbidden");
        const invalid = rejectUnknown(json, ["title", "classification"]); if (invalid) return invalid;
        if (json.title !== undefined && (typeof json.title !== "string" || !json.title.trim())) return fail(400, "invalid_request", { fields: { title: "required" } });
        if (json.classification !== undefined && (!Number.isInteger(json.classification) || json.classification > CLEARANCE)) return fail(422, "classification_invalid");
        if (json.title !== undefined) doc.title = json.title.trim();
        if (json.classification !== undefined) doc.classification = json.classification;
        doc.updatedAt = now();
        return reply(200, docJson(doc));
      }
      if (segments.length === 2 && method === "DELETE") {
        if (!editable) return fail(403, "forbidden");
        doc.deletingAt = Date.now(); doc.goneAt = Date.now() + removalMs; doc.updatedAt = now();
        return reply(202, docJson(doc));
      }
      if (segments.length === 3 && method === "POST" && (leaf === "reparse" || leaf === "cancel")) {
        if (!editable) return fail(403, "forbidden");
        const status = docStatus(doc);
        if (status === "deleting") return fail(409, "conflict");
        if (leaf === "cancel") {
          if (!["queued", "processing", "finalizing"].includes(status)) return fail(409, "conflict");
          doc.cancelled = true;
        } else {
          doc.cancelled = false; doc.failure = null; doc.attempts += 1;
          doc.queuedUntil = Date.now() + 100; doc.readyAt = Date.now() + processingMs;
        }
        doc.updatedAt = now();
        return reply(202, docJson(doc));
      }
      if (segments.length === 3 && method === "GET" && leaf === "preview") {
        if (docStatus(doc) !== "ready") return fail(409, "conflict");
        return reply(200, { format: "markdown", content: doc.content, truncated: false, bytes: doc.bytes });
      }
      if (segments.length === 3 && method === "GET" && leaf === "chunks") {
        const items = docStatus(doc) === "ready" ? doc.chunkIds.map(chunkId => chunkJson(state.chunks.get(chunkId))) : [];
        return page(items, query);
      }
      return fail(404, "not_found");
    }
    if (head === "chunks" && segments.length === 2) {
      const chunk = state.chunks.get(id);
      if (!chunk || !liveDoc(chunk.docId)) return fail(404, "not_found");
      if (method === "GET") return reply(200, chunkJson(chunk));
      if (method === "PATCH") {
        const doc = state.docs.get(chunk.docId);
        if (!kbAccess(state.kbs.get(doc.kbId)).canEdit) return fail(403, "forbidden");
        const invalid = rejectUnknown(json, ["content", "enabled", "expectedContentHash", "expectedUpdatedAt"]); if (invalid) return invalid;
        if (docStatus(doc) !== "ready") return fail(409, "conflict");
        if ((json.expectedContentHash !== undefined && json.expectedContentHash !== chunk.contentHash) ||
            (json.expectedUpdatedAt !== undefined && json.expectedUpdatedAt !== chunk.updatedAt)) {
          state.counters.chunkConflicts += 1;
          return reply(409, { error: { code: "conflict", message: "fixture conflict", details: { current: chunkJson(chunk) } } });
        }
        if (typeof json.content === "string") { chunk.content = json.content; chunk.contentHash = sha256(json.content); chunk.edited = true; }
        if (typeof json.enabled === "boolean") chunk.enabled = json.enabled;
        chunk.updatedAt = now();
        return reply(200, chunkJson(chunk));
      }
    }
    if (method === "POST" && path === "/api/v1/search") {
      const invalid = rejectUnknown(json, [...(supportsQueryRewrite ? ["queryRewrite"] : []), "knowledgeBaseIds", "documentIds", "query", "topK", "mode", "rerank", "vectorThreshold", "keywordThreshold", "rerankThreshold"]);
      if (invalid) return invalid;
      const kbs = readableKbs(json.knowledgeBaseIds); if (kbs.error) return kbs.error;
      const topK = json.topK ?? 10;
      if (!Number.isInteger(topK) || topK < 1 || topK > 30) return fail(400, "invalid_request", { fields: { topK: "1-30" } });
      if (json.mode !== undefined && !["hybrid", "vector", "keyword"].includes(json.mode)) return fail(400, "invalid_request", { fields: { mode: "unknown" } });
      if (typeof json.query !== "string" || !json.query.trim()) return fail(400, "invalid_request", { fields: { query: "required" } });
      const started = Date.now();
      if (json.queryRewrite !== undefined && typeof json.queryRewrite !== "boolean")
        return fail(400, "invalid_request", { field: "queryRewrite" });
      const rewrites = json.queryRewrite && json.query === "reimbursement" ? ["expense receipt", "purchase reports"] : [];
      const ranked = [json.query, ...rewrites].flatMap(query => search(query, kbs.ids, { topK, docIds: json.documentIds ?? [] }))
        .sort((a, b) => b.score - a.score || a.chunk.id.localeCompare(b.chunk.id));
      const unique = new Map();
      for (const hit of ranked) {
        if (!unique.has(hit.chunk.id)) unique.set(hit.chunk.id, hit);
      }
      return reply(200, { items: [...unique.values()].slice(0, topK).map(hitJson), tookMs: Date.now() - started,
        query: { original: json.query, rewritten: rewrites[0] ?? null, ...(rewrites.length ? { rewrites } : {}) },
        ...(json.queryRewrite ? { diagnostics: { queryRewriteOutcome: rewrites.length ? "ok" : "unchanged" } } : {}) });
    }
    if (head === "sessions") {
      if (segments.length === 1 && method === "GET") return page([...state.sessions.values()]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id)).map(sessionJson), query);
      if (segments.length === 1 && method === "POST") {
        const invalid = rejectUnknown(json, ["title", "knowledgeBaseIds", "chatModelId"]); if (invalid) return invalid;
        const kbs = readableKbs(json.knowledgeBaseIds); if (kbs.error) return kbs.error;
        const time = now();
        const session = { id: nextId("chat"), title: json.title ?? null, kbIds: kbs.ids, running: false, messages: [],
          createdAt: time, updatedAt: time, lastMessageAt: null };
        state.sessions.set(session.id, session);
        return reply(201, sessionJson(session));
      }
      const session = state.sessions.get(id);
      if (!session) return fail(404, "not_found");
      if (segments.length === 2 && method === "GET") return reply(200, sessionJson(session));
      if (segments.length === 2 && method === "DELETE") {
        state.runs.get(session.id)?.stop();
        state.sessions.delete(session.id);
        return reply(204, null);
      }
      if (leaf === "messages" && method === "GET") {
        const before = query.get("before") || query.get("cursor");
        const end = before ? session.messages.findIndex(message => message.id === before) : session.messages.length;
        const limit = Math.min(100, Math.max(1, Number(query.get("limit")) || 20));
        const items = session.messages.slice(Math.max(0, end - limit), Math.max(0, end));
        return reply(200, { items: items.map(message => ({ ...message })), nextCursor: end - limit > 0 ? items[0]?.id ?? null : null });
      }
      if (leaf === "chat" && method === "POST") {
        const invalid = rejectUnknown(json, ["query", "knowledgeBaseIds", "documentIds"]); if (invalid) return invalid;
        if (typeof json.query !== "string" || !json.query.trim()) return fail(400, "invalid_request", { fields: { query: "required" } });
        if (state.runs.has(session.id)) return fail(409, "session_busy");
        const kbs = json.knowledgeBaseIds ? readableKbs(json.knowledgeBaseIds) : { ids: session.kbIds };
        if (kbs.error) return kbs.error;
        const run = startRun(session, json.query, kbs.ids, json.documentIds ?? []);
        attach(response, run, 0);
        return null;
      }
      if (leaf === "stop" && method === "POST") {
        const run = state.runs.get(session.id);
        run?.stop();
        return reply(200, { stopped: Boolean(run) });
      }
      if (leaf === "stream" && method === "GET") {
        const run = state.runs.get(session.id);
        if (!run) return reply(204, null);
        attach(response, run, Number(query.get("afterSeq")) || 0);
        return null;
      }
    }
    return fail(404, "not_found");
  }

  function createDocument(request, kb, kind, json, raw) {
    const key = request.headers["idempotency-key"];
    if (key !== undefined && !REQUEST_ID.test(key)) return fail(400, "invalid_request", { fields: { "Idempotency-Key": "pattern" } });
    let draft;
    if (kind === "file") {
      const form = parseMultipart(request.headers["content-type"], raw);
      if (!form?.file) return fail(400, "invalid_request", { fields: { file: "required" } });
      const extra = Object.keys(form.fields).filter(name => !["title", "classification"].includes(name));
      if (extra.length) return fail(400, "invalid_request", { fields: Object.fromEntries(extra.map(name => [name, "unknown field"])) });
      const fileType = /\.([^./]*)$/.exec(form.file.fileName)?.[1]?.toLowerCase() ?? "";
      if (!supportedFileTypes.includes(fileType)) return fail(415, "unsupported_media_type", { supported: [...supportedFileTypes] });
      const content = form.file.bytes.toString("utf8");
      draft = { sourceType: "file", fileName: form.file.fileName, title: form.fields.title?.trim() || form.file.fileName,
        classification: form.fields.classification === undefined ? 0 : Number(form.fields.classification), content };
    } else if (kind === "text") {
      const invalid = rejectUnknown(json, ["title", "content", "classification"]); if (invalid) return invalid;
      if (typeof json.title !== "string" || !json.title.trim() || typeof json.content !== "string") return fail(400, "invalid_request", { fields: { title: "required", content: "required" } });
      if (Buffer.byteLength(json.content) > 2 * 1024 * 1024) return fail(413, "payload_too_large", { limit: 2 * 1024 * 1024 });
      draft = { sourceType: "text", title: json.title.trim(), classification: json.classification ?? 0, content: json.content };
    } else if (kind === "url") {
      const invalid = rejectUnknown(json, ["url", "title", "classification"]); if (invalid) return invalid;
      let parsed;
      try { parsed = new URL(json.url); } catch { return fail(400, "invalid_request", { fields: { url: "invalid" } }); }
      if (!/^https?:$/.test(parsed.protocol)) return fail(400, "invalid_request", { fields: { url: "http(s) only" } });
      // The fixture never fetches: the "fetched" body is a fixed placeholder.
      draft = { sourceType: "url", sourceUrl: parsed.href, title: json.title?.trim() || parsed.href, classification: json.classification ?? 0,
        content: `# ${parsed.hostname}\n\nPlaceholder content for ${parsed.href}; the fixture does not fetch URLs.`,
        failure: /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(parsed.hostname) ? { code: "fetch_blocked", message: "fixture SSRF policy", retryable: false } : null };
    } else return fail(404, "not_found");
    if (!Number.isInteger(draft.classification) || draft.classification < kb.classification || draft.classification > CLEARANCE) return fail(422, "classification_invalid");
    if (key !== undefined && state.idempotency.has(`${kb.id}\n${key}`)) {
      const existing = state.docs.get(state.idempotency.get(`${kb.id}\n${key}`));
      state.counters.replays += 1;
      return reply(200, docJson(existing), { "Idempotent-Replayed": "true" });
    }
    const hash = sha256(draft.content);
    const duplicate = docsOf(kb.id).find(doc => doc.deletingAt === null &&
      (draft.sourceType === "url" ? doc.sourceUrl === draft.sourceUrl : draft.sourceType === "file" && doc.sourceType === "file" && doc.contentHash === hash));
    if (duplicate) {
      state.counters.duplicates += 1;
      return reply(409, { error: { code: "duplicate_document", message: "fixture duplicate_document", details: { existing: docJson(duplicate) } } });
    }
    const doc = addDocument({ kbId: kb.id, ...draft });
    if (draft.sourceType === "file") state.counters.uploads += 1;
    if (key !== undefined) state.idempotency.set(`${kb.id}\n${key}`, doc.id);
    return reply(201, docJson(doc));
  }

  const server = createServer((request, response) => {
    const handler = (async () => {
      const url = new URL(request.url, "http://fixture.invalid");
      const requestId = REQUEST_ID.test(request.headers["x-request-id"] || "") ? request.headers["x-request-id"] : `fixture-req-${state.sequence + 1}`;
      const record = { method: request.method, path: url.pathname, workspace: request.headers["x-workspace-id"] ?? null,
        requestId: request.headers["x-request-id"] ?? null, idempotencyKey: request.headers["idempotency-key"] ?? null, status: null };
      state.requests.push(record);
      response.setHeader("X-Request-ID", requestId);
      const multipart = /^multipart\/form-data/i.test(request.headers["content-type"] || "");
      const raw = await readBody(request, multipart ? maxUploadBytes + 64 * 1024 : MAX_JSON_BYTES);
      let result;
      if (raw === null) result = fail(413, "payload_too_large", { limit: maxUploadBytes });
      else {
        let json = null;
        if (!multipart && raw.length) {
          try { json = JSON.parse(raw.toString("utf8")); } catch { json = undefined; }
        }
        result = json === undefined || (json !== null && (typeof json !== "object" || Array.isArray(json)))
          ? fail(400, "invalid_request")
          : await route(request, response, url, json ?? {}, raw);
      }
      if (result === null) { record.status = 200; return; }
      record.status = result.status;
      if (result.body?.error) result.body.error.requestId = requestId;
      const binary = Buffer.isBuffer(result.body);
      const body = result.body === null ? "" : binary ? result.body : JSON.stringify(result.body);
      response.writeHead(result.status, { ...(body && !binary ? { "content-type": "application/json; charset=utf-8" } : {}), ...result.headers });
      response.end(body);
    })().catch(error => {
      if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "internal", message: "fixture internal error" } }));
      state.lastError = error.message;
    });
    active.add(handler);
    void handler.finally(() => active.delete(handler));
  });

  return {
    server, state,
    get requests() { return state.requests; },
    get counters() { return { ...state.counters }; },
    enableQueryRewrite() { supportsQueryRewrite = true; },
    async listen() {
      await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
      return server.address().port;
    },
    async close() {
      for (const run of state.runs.values()) run.stop();
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await Promise.allSettled([...active]);
      await closed;
    },
    knowledgeBaseByName: name => [...state.kbs.values()].filter(kb => kb.name === name && kbStatus(kb) !== "gone").map(kbJson)[0] ?? null,
    knowledgeBaseStatus: id => { const kb = state.kbs.get(id); return kb ? kbStatus(kb) : null; },
    documents: kbId => docsOf(kbId).map(docJson),
    chunks: docId => (state.docs.get(docId)?.chunkIds ?? []).map(chunkId => chunkJson(state.chunks.get(chunkId))),
    activeAuthSessions: () => [...state.authSessions.values()].filter(session => !session.revoked).length,
    /** Another client edits a chunk, so a stale edit from KCoder must get a 409 conflict. */
    editChunkElsewhere(chunkId, content) {
      const chunk = state.chunks.get(chunkId);
      if (!chunk) throw new Error(`Unknown fixture chunk ${chunkId}`);
      chunk.content = content; chunk.contentHash = sha256(content); chunk.edited = true; chunk.updatedAt = now();
      return chunkJson(chunk);
    },
  };
}

/** Start the fixture on a loopback port owned by the run context. */
export async function startKunlunKbFixture(context, options = {}) {
  const fixture = createKunlunKbFixture({ ...options, onSecret: value => context.registerSecret(value) });
  context.registerSecret(options.password);
  const port = await fixture.listen();
  context.registerPort(options.label || "kunlun-kb-fixture", port);
  context.addCleanup("close Kunlun KB fixture", () => fixture.close());
  return Object.assign(fixture, { port, baseUrl: `http://127.0.0.1:${port}` });
}

// Manual use: `KUNLUN_FIXTURE_PASSWORD=... node kunlun-kb-fixture.mjs` prints the address.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const fixture = createKunlunKbFixture({ password: process.env.KUNLUN_FIXTURE_PASSWORD });
  const port = await fixture.listen();
  console.log(JSON.stringify({ baseUrl: `http://127.0.0.1:${port}`, username: KUNLUN_FIXTURE_USERNAME }));
  const stop = () => fixture.close().then(() => process.exit(0));
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
}
