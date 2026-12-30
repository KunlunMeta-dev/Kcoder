import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./work-broker.test-support.js";

const read = { teamWorkReadV1: true };
const all = {
  ...read,
  teamWorkPlanV1: true,
  teamWorkRunV1: true,
  teamWorkReviewV1: true,
};
const root = { threadId: "thread-1", workId: "work-1" };
const fullReport = "测".repeat(21845) + "!";
const graphRef = { ...root, graphId: "graph-1" };
const nodes = [
  { nodeId: "n1", sourceThreadId: "thread-2", workId: "work-2", dependsOn: [] },
];
const graph = {
  ...graphRef,
  graphRevision: 1,
  state: "draft",
  title: "Example",
  nodes,
  attempts: [],
};
const save = { ...root, nodes, requestId: "save-1", title: graph.title };
const operation = {
  requestId: save.requestId,
  method: "team/plan/save",
  graphId: graph.graphId,
  state: "accepted",
};
const control = {
  ...graphRef,
  requestId: "stop-1",
  graphRevision: 1,
  action: "stop",
};

async function setup(t, offer = all, support = all, transport = "local") {
  const f = fixture(transport);
  t.after(() => f.broker.clearTransientState());
  const owner = f.client("owner");
  const init = {
    protocolVersion: "2026-07-27",
    clientInfo: { name: "team-work-test", version: "1" },
    capabilities: { experimental: offer },
  };
  const sent = await f.request(owner, "i", "initialize", init);
  await f.respond(sent.id, {
    result: {
      protocolVersion: init.protocolVersion,
      capabilities: { experimental: { residentThreads: true, ...support } },
    },
  });
  const caps = owner.messages.at(-1).result.capabilities.experimental;
  f.broker.threadOwners.set(root.threadId, owner);
  return { ...f, owner, caps, sent, init };
}

test("read client never gains write or worker access from a shared session", async (t) => {
  const f = await setup(
    t,
    read,
    { ...all, teamWorkerV1: true, teamWorkEventsV1: true },
    "ssh",
  );
  assert.equal(f.sent.params.capabilities.experimental.teamWorkRunV1, true);
  assert.equal(f.caps.teamWorkReadV1, true);
  for (const cap of [
    "teamWorkerV1",
    "teamWorkEventsV1",
    "teamWorkPlanV1",
    "teamWorkRunV1",
  ])
    assert.notEqual(f.caps[cap], true);
  for (const [method, params] of [
    ["team/start", control],
    ["team/plan/save", save],
    ["team/worker/claim", root],
  ]) {
    assert.equal(await f.request(f.owner, method, method, params), null);
    assert.equal(f.owner.messages.at(-1).error.code, -32601);
  }
  const peer = f.client("legacy");
  await f.request(peer, "init-2", "initialize", {
    ...f.init,
    capabilities: { experimental: {} },
  });
  assert.notEqual(
    peer.messages.at(-1).result.capabilities.experimental.teamWorkReadV1,
    true,
  );
  const count = f.owner.messages.length;
  await f.notify({ ...graphRef, graphRevision: 4 }, "team/changed");
  assert.equal(f.owner.messages.length, count);
});

test("only an attached local project creator can register the exact reserved work", async (t) => {
  const capabilities = { ...all, teamWorkCreateV1: true, teamWorkPrepareV1: true };
  const f = await setup(t, capabilities, capabilities);
  const method = "team/work/create";
  const data = { ...root, workId: "team-project-42", title: "Plan", requestId: "project-42" };
  assert.equal(f.caps.teamWorkCreateV1, true);
  for (const patch of [{ workId: "other" }, { title: " " }, { title: "任".repeat(171) }, { extra: true }]) {
    assert.equal(await f.request(f.owner, "invalid", method, { ...data, ...patch }), null);
    assert.equal(f.owner.messages.at(-1).error.code, -32602);
  }
  const sent = await f.request(f.owner, "create", method, data);
  const result = { threadId: data.threadId, workId: data.workId };
  await f.respond(sent.id, { result });
  assert.deepEqual(f.owner.messages.at(-1).result, result);
  const repeat = await f.request(f.owner, "repeat", method, data);
  await f.respond(repeat.id, { result: { ...result, threadId: "other" } });
  assert.ok(f.owner.messages.at(-1).error);
  f.broker.threadOwners.clear();
  assert.equal(await f.request(f.owner, "detached", method, data), null);
  for (const [offer, support, transport] of [
    [capabilities, all, "local"],
    [{ ...capabilities, teamWorkRunV1: false }, capabilities, "local"],
    [capabilities, capabilities, "ssh"],
    [capabilities, { ...capabilities, teamExecutorCodexV1: true }, "local"],
  ]) {
    const other = await setup(t, offer, support, transport);
    assert.notEqual(other.caps.teamWorkCreateV1, true);
    assert.equal(await other.request(other.owner, "denied", method, data), null);
  }
});

test("unbound project members require a negotiated local creator and no member owner", async (t) => {
  const old = { ...all, teamWorkCreateV1: true, teamWorkPrepareV1: true };
  const current = { ...old, teamWorkDeferredMembersV1: true };
  const draft = {
    ...save,
    workId: "team-project-42",
    nodes: [{
      nodeId: "n1", sourceThreadId: "slot-n1", workId: "slot-n1",
      scopeRef: "prepare", title: "Implement", dependsOn: [],
    }],
  };
  for (const [offer, support, transport] of [
    [current, old, "local"],
    [old, current, "local"],
    [current, current, "ssh"],
    [{ ...current, teamWorkCreateV1: false }, current, "local"],
  ]) {
    const f = await setup(t, offer, support, transport);
    assert.notEqual(f.caps.teamWorkDeferredMembersV1, true);
    assert.equal(await f.request(f.owner, 1, "team/plan/save", draft), null);
    assert.equal(f.owner.messages.at(-1).error.code, -32601);
  }
  const f = await setup(t, current, current);
  assert.equal(f.caps.teamWorkDeferredMembersV1, true);
  const sent = await f.request(f.owner, 1, "team/plan/save", draft);
  assert.deepEqual(sent.params, draft);
  assert.equal(f.broker.threadOwners.has("slot-n1"), false);
});

test("old host and read-less client cannot use team methods", async (t) => {
  for (const [offer, support] of [
    [all, {}],
    [{ teamWorkRunV1: true }, all],
  ]) {
    const f = await setup(t, offer, support);
    assert.notEqual(f.caps.teamWorkRunV1, true);
    assert.equal(await f.request(f.owner, 1, "team/control", control), null);
    assert.equal(await f.request(f.owner, 2, "team/list", root), null);
  }
});

test("team reads bind every result to the requested original identity and exclude private fields", async (t) => {
  const f = await setup(t);
  f.broker.threadOwners.clear();
  const list = await f.request(f.owner, 1, "team/list", root);
  await f.respond(list.id, { result: { graphs: [graph] } });
  assert.deepEqual(f.owner.messages.at(-1).result, { graphs: [graph] });
  assert.equal(f.owner.messages.at(-1).collectionScope, "team");
  for (const invalid of [
    { ...graph, workId: "other" },
    { ...graph, graphId: "other" },
    { ...graph, threadId: "other" },
    { ...graph, nodes: [{ ...nodes[0], secret: "sensitive" }] },
  ]) {
    const read = await f.request(f.owner, 2, "team/read", graphRef);
    await f.respond(read.id, { result: { graph: invalid } });
    assert.ok(f.owner.messages.at(-1).error);
    assert.doesNotMatch(JSON.stringify(f.owner.messages.at(-1)), /sensitive/);
  }
  const query = await f.request(f.owner, 3, "team/operation/read", {
    ...root,
    requestId: save.requestId,
    method: operation.method,
  });
  await f.respond(query.id, { result: { operation } });
  assert.deepEqual(f.owner.messages.at(-1).result.operation, operation);
});

test("team mutations check wire identity and thread owner on ingress and completion", async (t) => {
  const f = await setup(t);
  for (const invalid of [
    { ...save, path: "/private" },
    { ...save, nodes: [{ ...nodes[0], accountId: "other" }] },
    { ...save, requestId: "" },
    { ...save, graphRevision: 9 },
  ]) {
    assert.equal(await f.request(f.owner, 1, "team/plan/save", invalid), null);
    assert.equal(f.owner.messages.at(-1).error.code, -32602);
  }
  const valid = await f.request(f.owner, 1, "team/plan/save", save);
  await f.respond(valid.id, { result: { graph, operation } });
  assert.deepEqual(f.owner.messages.at(-1).result, { graph, operation });
  const req = await f.request(f.owner, 2, "team/control", control);
  f.broker.threadOwners.clear();
  await f.respond(req.id, { result: { graph, operation } });
  assert.equal(f.owner.messages.at(-1).error.code, -32034);
  assert.equal(await f.request(f.owner, 3, "team/control", control), null);
  assert.equal(f.owner.messages.at(-1).error.code, -32023);
  f.broker.threadOwners.set(root.threadId, f.owner);
  f.broker.ephemeralThreadOwners.set("thread-2", f.owner);
  assert.equal(await f.request(f.owner, 4, "team/plan/save", save), null);
  assert.equal(f.owner.messages.at(-1).error.code, -32023);
});

test("revoked read and foreign write receipts cannot expose target diagnostics or confirm delivery", async (t) => {
  const f = await setup(t);
  const stale = await f.request(f.owner, 1, "team/plan/save", save);
  await f.respond(stale.id, {
    result: { graph, operation: { ...operation, requestId: "other" } },
  });
  assert.equal(f.owner.messages.at(-1).error.code, -32034);
  const read = await f.request(f.owner, 2, "team/read", graphRef);
  f.owner.revoke();
  await f.respond(read.id, {
    error: { code: -32603, message: "private path" },
  });
  assert.doesNotMatch(JSON.stringify(f.owner.messages.at(-1)), /private path/);
});

test("plain text and lifecycle do not unlock interactions or run cancellation", async (t) => {
  const caps = {
    continuousWorkReadV1: true,
    continuousWorkTextQueueV1: true,
    continuousWorkLifecycleV1: true,
  };
  const f = await setup(t, caps, caps);
  const submit = {
    ...root,
    inputId: "i",
    requestId: "r",
    text: "hello",
    expectedRevision: 1,
  };
  const stop = {
    ...root,
    action: "stop",
    target: { kind: "work" },
    expectedRevision: 1,
    requestId: "s",
  };
  assert.ok(await f.request(f.owner, 1, "work/input/submit", submit));
  assert.ok(await f.request(f.owner, 2, "work/control", stop));
  assert.equal(
    await f.request(f.owner, 3, "work/control", {
      ...stop,
      action: "cancel_run",
      target: {
        kind: "turn",
        threadId: root.threadId,
        turnId: "t",
        attemptId: "a",
      },
    }),
    null,
  );
  assert.equal(
    await f.request(f.owner, 4, "work/input/submit", {
      ...submit,
      interaction: {},
    }),
    null,
  );
});

test("bounded review outputs are visible only on a matching terminal candidate receipt", async (t) => {
  const f = await setup(t);
  const attempt = {
    nodeId: "n1",
    attemptId: "a1",
    generation: 1,
    state: "reported",
  };
  const result = {
    graph: {
      ...graph,
      state: "waiting_review",
      attempts: [attempt],
      resultId: "r1",
    },
    outputs: [{ nodeId: "n1", attemptId: "a1", text: "verified\n" }],
  };
  const request = async (method, payload) => {
    const req = await f.request(f.owner, 1, method, graphRef);
    await f.respond(req.id, { result: payload });
    return f.owner.messages.at(-1);
  };
  assert.deepEqual((await request("team/result/read", result)).result, result);
  assert.equal(Buffer.byteLength(fullReport), 65536);
  const full = { ...result, outputs: [{ ...result.outputs[0], text: fullReport }] };
  assert.deepEqual((await request("team/result/read", full)).result, full);
  assert.ok((await request("team/read", result)).error);
  assert.ok(
    (
      await request("team/result/read", {
        ...result,
        graph: { ...result.graph, state: "running" },
      })
    ).error,
  );
  for (const invalid of [
    { attemptId: "other" },
    { text: fullReport + "!" },
    { path: "private" },
  ])
    assert.ok(
      (
        await request("team/result/read", {
          ...result,
          outputs: [{ ...result.outputs[0], ...invalid }],
        })
      ).error,
    );
});

test("only the pending team reads can deliver 32 complete reports across JSONL chunks", async (t) => {
  const caps = { ...all, teamWorkKnowledgeV1: true };
  const f = await setup(t, caps, caps);
  const delivered = [];
  f.owner.sendWithQueueStatus = (message, pending) => {
    assert.equal(pending.client, f.owner);
    assert.equal(pending.clientId, message.id);
    assert.equal(message.collectionScope, "team");
    delivered.push(pending.method);
    f.owner.messages.push(message);
    return { queued: true, writable: true };
  };
  const rows = Array.from({ length: 32 }, (_, i) => ({
    nodeId: "n" + i, attemptId: "a" + i, text: fullReport,
  }));
  const result = {
    graph: {
      ...graph, state: "completed", resultId: "r1",
      nodes: rows.map(({ nodeId }) => ({
        nodeId, sourceThreadId: "thread-" + nodeId, workId: "work-" + nodeId, dependsOn: [],
      })),
      attempts: rows.map(({ nodeId, attemptId }) => ({
        nodeId, attemptId, generation: 1, state: "verified",
      })),
    },
    outputs: rows,
  };
  for (const method of ["team/result/read", "team/knowledge/read"]) {
    const clientId = "web-" + method;
    const req = await f.request(f.owner, clientId, method, graphRef);
    assert.equal(typeof req.id, "number");
    const envelope = method === "team/result/read"
      ? { id: req.id, jsonrpc: "2.0", result }
      : { jsonrpc: "2.0", id: req.id, result };
    const frame = Buffer.from(JSON.stringify(envelope) + "\n");
    assert.ok(frame.byteLength > 2 * 1024 * 1024);
    for (let start = 0; start < frame.length; start += 32767)
      f.broker.processStdoutChunk(frame.subarray(start, start + 32767));
    assert.equal(f.owner.messages.at(-1).id, clientId);
    assert.deepEqual(f.owner.messages.at(-1).result?.outputs, rows);
  }
  assert.deepEqual(delivered, ["team/result/read", "team/knowledge/read"]);
});

test("a report request cannot enlarge another response, an error or a mismatched ID", async (t) => {
  const f = await setup(t);
  const dropped = t.mock.method(f.broker, "handleDroppedFrame");
  const rejected = (id, count) => {
    assert.equal(dropped.mock.callCount(), count);
    assert.equal(f.owner.messages.at(-1).id, id);
    // Team projection suppresses backend error details.
    assert.equal(f.owner.messages.at(-1).error?.code, -32603);
  };
  const large = "x".repeat(2 * 1024 * 1024);
  const report = await f.request(f.owner, "report", "team/result/read", graphRef);
  const other = await f.request(f.owner, "other", "team/read", graphRef);
  await f.respond(other.id, { result: { outputs: [large] } });
  rejected("other", 1);
  await f.respond(report.id, { error: { code: -32603, message: large } });
  rejected("report", 2);
  const forged = await f.request(f.owner, "forged", "team/result/read", graphRef);
  const live = await f.request(f.owner, "live", "team/read", graphRef);
  f.broker.processStdoutChunk(Buffer.from(
    `{"id":${forged.id},"jsonrpc":"2.0","result":{"outputs":["${large}"]},"id":${live.id}}\n`,
  ));
  rejected("forged", 3);
  const over = await f.request(f.owner, "over", "team/result/read", graphRef);
  f.broker.processStdoutChunk(Buffer.from(`{"jsonrpc":"2.0","id":${over.id},"result":{"outputs":["`));
  const bytes = Buffer.alloc(1024 * 1024, 120);
  for (let i = 0; i < 16; i++) f.broker.processStdoutChunk(bytes);
  f.broker.processStdoutChunk(Buffer.from('"]}}\n'));
  rejected("over", 4);
  await f.respond(live.id, { result: { graph } });
  assert.equal(f.owner.messages.at(-1).id, "live");
  assert.deepEqual(f.owner.messages.at(-1).result.graph, graph);
});

test("team knowledge and prepared work each require negotiated authorization", async (t) => {
  const limited = await setup(t);
  const publish = {
    ...graphRef,
    graphRevision: 2,
    requestId: "p1",
    nodeId: "n1",
    resultId: "r1",
    action: "publish",
  };
  const draft = {
    ...save,
    nodes: [{ ...nodes[0], scopeRef: "prepare", title: "new task" }],
  };
  assert.equal(
    await limited.request(limited.owner, 1, "team/knowledge/set", publish),
    null,
  );
  assert.equal(
    await limited.request(limited.owner, 2, "team/plan/save", draft),
    null,
  );
  const caps = { ...all, teamWorkKnowledgeV1: true, teamWorkPrepareV1: true };
  const f = await setup(t, caps, caps);
  assert.equal(f.caps.teamWorkKnowledgeV1, true);
  assert.ok(await f.request(f.owner, 1, "team/knowledge/set", publish));
  assert.ok(await f.request(f.owner, 2, "team/plan/save", draft));
  const query = await f.request(f.owner, 3, "team/knowledge/read", graphRef);
  const output = { nodeId: "n1", attemptId: "a1", text: "approved" };
  await f.respond(query.id, {
    result: {
      graph: {
        ...graph,
        state: "completed",
        resultId: "r1",
        attempts: [
          { nodeId: "n1", attemptId: "a1", generation: 1, state: "verified" },
        ],
      },
      outputs: [output],
    },
  });
  assert.deepEqual(f.owner.messages.at(-1).result.outputs, [output]);
});

for (const cap of ["teamExecutorCodexV1", "teamExecutorClaudeV1"]) {
  test(
    cap + " execution requires bilateral opt-in without blocking stop",
    async (t) => {
      const f = await setup(t, all, { ...all, [cap]: true });
      assert.equal(f.sent.params.capabilities.experimental[cap], true);
      assert.notEqual(f.caps[cap], true);
      const now = { ...graphRef, graphRevision: 1, requestId: "run-1" };
      for (const [method, extra] of [
        ["team/start", {}],
        ["team/retry", { nodeId: "n1", attemptId: "a1" }],
        ["team/control", { action: "resume" }],
      ]) {
        assert.equal(
          await f.request(f.owner, 1, method, { ...now, ...extra }),
          null,
        );
        assert.equal(f.owner.messages.at(-1).error.code, -32601);
      }
      assert.ok(await f.request(f.owner, 2, "team/control", control));
      const optIn = { ...all, teamWorkExecutorV1: true, [cap]: true };
      const approved = await setup(t, optIn, optIn);
      assert.equal(approved.caps[cap], true);
      assert.equal(
        await approved.request(approved.owner, 1, "team/start", now),
        null,
      );
      assert.ok(
        await approved.request(approved.owner, 2, "team/start", {
          ...now,
          executorToken: "a".repeat(64),
        }),
      );
    },
  );
}

test("generated graph contract rejects invalid enum values in a response", async (t) => {
  const f = await setup(t);
  const r = await f.request(f.owner, "read", "team/read", graphRef);
  await f.respond(r.id, {
    result: { graph: { ...graph, state: "unrecognized_success" } },
  });
  assert.equal(f.owner.messages.at(-1).error.code, -32603);
});

test("stop and revoke can settle with only a receipt bound to the exact graph and request", async (t) => {
  const caps = { ...all, teamWorkKnowledgeV1: true };
  const f = await setup(t, caps, caps);
  for (const [method, params] of [
    ["team/control", control],
    [
      "team/knowledge/set",
      { ...control, action: "revoke", nodeId: "n1", resultId: "r1" },
    ],
  ]) {
    const op = {
      method,
      graphId: params.graphId,
      requestId: params.requestId,
      state: "accepted",
    };
    const ask = async (input, result) => {
      const req = await f.request(f.owner, "close", method, input);
      await f.respond(req.id, { result });
      return f.owner.messages.at(-1);
    };
    assert.deepEqual((await ask(params, { operation: op })).result, {
      operation: op,
    });
    for (const mismatch of [
      { graphId: "other" },
      { requestId: "other" },
      { method: "team/start" },
    ]) {
      assert.equal(
        (await ask(params, { operation: { ...op, ...mismatch } })).error.code,
        -32034,
      );
    }
    assert.equal(
      (
        await ask(
          { ...params, action: params.action === "stop" ? "pause" : "publish" },
          { operation: op },
        )
      ).error.code,
      -32034,
    );
  }
});

test("model suggestions require the original owner, native opt-in and immutable selected work bindings", async (t) => {
  const offer = { ...all, teamWorkSuggestV1: true };
  const other = {
    nodeId: "n2",
    sourceThreadId: "thread-3",
    workId: "work-3",
    dependsOn: [],
    title: "Review",
  };
  const p = { ...save, nodes: [...nodes, other] };
  const good = {
    nodes: [nodes[0], { ...other, dependsOn: ["n1"] }],
    order: ["n1", "n2"],
  };
  for (const [flags, support] of [
    [all, offer],
    [offer, { ...offer, teamExecutorCodexV1: true }],
    [offer, { ...offer, teamWorkRunV1: false }],
  ]) {
    const f = await setup(t, flags, support);
    assert.notEqual(f.caps.teamWorkSuggestV1, true);
    assert.equal(await f.request(f.owner, 1, "team/plan/suggest", p), null);
  }
  const f = await setup(t, offer, offer);
  assert.equal(f.caps.teamWorkSuggestV1, true);
  const req = async (result) => {
    const sent = await f.request(f.owner, 2, "team/plan/suggest", p);
    assert.deepEqual(sent.params, p);
    await f.respond(sent.id, { result });
    return f.owner.messages.at(-1);
  };
  assert.deepEqual((await req(good)).result, good);
  for (const reason of ["suggestion_already_requested", "team_suggestion_limit", "private detail"]) {
    const sent = await f.request(f.owner, 4, "team/plan/suggest", p);
    await f.respond(sent.id, { error: { code: -32602, message: reason, data: "private" } });
    assert.deepEqual(f.owner.messages.at(-1).error, {
      code: -32602,
      message: reason === "private detail" ? "Team work request rejected" : reason,
    });
  }
  for (const invalid of [
    { ...good, order: ["n2", "n1"] },
    { ...good, nodes: [nodes[0]] },
    ...[
      { sourceThreadId: "forged" },
      { title: "other" },
      { dependsOn: ["n2"] },
      { dependsOn: ["n1", "n1"] },
      { secret: "secret" },
    ].map((change) => ({
      ...good,
      nodes: [nodes[0], { ...good.nodes[1], ...change }],
    })),
  ])
    assert.ok((await req(invalid)).error);
  f.broker.threadOwners.clear();
  assert.equal(await f.request(f.owner, 3, "team/plan/suggest", p), null);
});

for (const client of ["legacy", "team"]) {
  for (const host of ["legacy", "team"]) {
    test(`team planning negotiation with ${client} client and ${host} host`, async (t) => {
      const optIn = { ...all, teamWorkEventsV1: true };
      const f = await setup(
        t,
        client === "team" ? optIn : {},
        host === "team" ? optIn : {},
      );
      const enabled = client === "team" && host === "team";
      assert.equal(f.caps.teamWorkPlanV1 === true, enabled);
      assert.equal(f.caps.teamWorkReadV1 === true, enabled);
      assert.equal(f.caps.teamWorkEventsV1 === true, enabled);
      for (const [method, params, result] of [
        ["team/plan/save", save, { graph, operation }],
        ["team/list", root, { graphs: [graph] }],
      ]) {
        const req = await f.request(f.owner, method, method, params);
        if (enabled) {
          assert.deepEqual(req.params, params);
          await f.respond(req.id, { result });
          assert.deepEqual(f.owner.messages.at(-1).result, result);
        } else {
          assert.equal(req, null);
          assert.equal(f.owner.messages.at(-1).error.code, -32601);
        }
      }
      // Malformed events and cursors never imply delivery or pagination.
      const observed = f.owner.messages.length;
      const notice = { ...graphRef, eventId: "duplicate", graphRevision: 1 };
      await f.notify(notice, "team/changed");
      await f.notify(notice, "team/changed");
      assert.equal(f.owner.messages.length, observed);
      assert.equal(
        await f.request(f.owner, "cursor", "team/list", {
          ...root,
          cursor: "expired",
        }),
        null,
      );
      assert.equal(
        f.owner.messages.at(-1).error.code,
        enabled ? -32602 : -32601,
      );
      assert.equal(
        await f.request(f.owner, "unknown", "team/plan/unknown", root),
        null,
      );
      assert.equal(f.owner.messages.at(-1).error.code, -32601);
      if (enabled) {
        f.owner.revoke();
        assert.equal(
          await f.request(f.owner, "revoked", "team/plan/save", save),
          null,
        );
        assert.equal(f.owner.messages.at(-1).error.code, -32001);
      }
    });
  }
}

test("team changes are exact monotonic invalidations for the authenticated client observing a graph", async (t) => {
  const events = { ...read, teamWorkEventsV1: true };
  const f = await setup(t, events, events, "ssh");
  const other = f.client("other");
  await f.request(other, "init-other", "initialize", f.init);
  assert.equal(f.sent.params.capabilities.experimental.teamWorkEventsV1, true);
  assert.equal(f.caps.teamWorkEventsV1, true);
  const notice = { ...graphRef, graphRevision: 4 };
  const emit = (params) => f.notify(params, "team/changed");
  const seen = (client) =>
    client.messages.filter((message) => message.method === "team/changed");
  await emit(notice);
  assert.deepEqual(seen(f.owner), []);
  const readGraph = await f.request(f.owner, "observe", "team/read", graphRef);
  await f.respond(readGraph.id, { result: { graph } });
  for (const bad of [
    { ...notice, graphRevision: 0 },
    { ...notice, graphRevision: 1 },
    { ...notice, graphRevision: 1.1 },
    { ...notice, graphRevision: Number.MAX_SAFE_INTEGER + 1 },
    { ...notice, workId: "other" },
    { ...notice, threadId: "other" },
    { ...notice, graphId: "other" },
    { ...notice, text: "private" },
  ])
    await emit(bad);
  await f.respond("forged", { method: "team/changed", params: notice });
  assert.deepEqual(seen(f.owner), []);
  await emit(notice);
  await emit(notice);
  await emit({ ...notice, graphRevision: 3 });
  assert.deepEqual(seen(f.owner), [
    {
      jsonrpc: "2.0",
      method: "team/changed",
      params: notice,
      collectionScope: "team",
    },
  ]);
  f.broker.threadOwners.set(root.threadId, other);
  await emit({ ...notice, graphRevision: 5 });
  assert.deepEqual(seen(other), []);
  f.broker.threadOwners.set(root.threadId, f.owner);
  f.broker.ephemeralThreadOwners.set(root.threadId, f.owner);
  await emit({ ...notice, graphRevision: 6 });
  f.broker.ephemeralThreadOwners.clear();
  f.owner.revoke();
  await emit({ ...notice, graphRevision: 7 });
  assert.equal(seen(f.owner).length, 1);
  assert.deepEqual(seen(other), []);
});

test("a team change cannot cross an in-flight owner replacement or enlist an unnegotiated client", async (t) => {
  const optIn = { ...read, teamWorkEventsV1: true };
  for (const [offer, host] of [
    [optIn, optIn],
    [optIn, read],
    [read, optIn],
  ]) {
    const f = await setup(t, offer, host);
    const pending = await f.request(f.owner, "read", "team/list", root);
    await f.respond(pending.id, { result: { graphs: [graph] } });
    const notice = {
      jsonrpc: "2.0",
      method: "team/changed",
      params: { ...graphRef, graphRevision: 8 },
    };
    f.broker.routeServerMessage(notice);
    if (offer === optIn && host === optIn) f.broker.threadOwners.clear();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      f.owner.messages.some((message) => message.method === "team/changed"),
      false,
    );
  }
});

test("policy needs an explicit session and host agreement and model suggestions cannot edit the role", async (t) => {
  const policy = { ...all, teamWorkPolicyV1: true, teamWorkSuggestV1: true };
  const expert = {
    id: "auditor",
    version: "v1",
    definitionSha256: "a".repeat(64),
  };
  const item = { ...nodes[0], priority: "high", expert };
  const draft = { ...save, nodes: [item] };
  for (const [client, backend] of [
    [all, policy],
    [policy, all],
  ]) {
    const denied = await setup(t, client, backend);
    assert.notEqual(denied.caps.teamWorkPolicyV1, true);
    assert.equal(
      await denied.request(denied.owner, 33, "team/plan/save", draft),
      null,
    );
  }
  const f = await setup(t, policy, policy);
  assert.equal(f.caps.teamWorkPolicyV1, true);
  const sent = await f.request(f.owner, 34, "team/plan/save", draft);
  assert.deepEqual(sent.params, draft);
  await f.respond(sent.id, {
    result: { graph: { ...graph, nodes: [item] }, operation },
  });
  assert.deepEqual(f.owner.messages.at(-1).result.graph.nodes, [item]);
  for (const override of [
    { priority: "urgent" },
    { expert: { ...expert, definitionSha256: "bad" } },
    { expert: { ...expert, token: "bad" } },
  ]) {
    assert.equal(
      await f.request(f.owner, 35, "team/plan/save", {
        ...draft,
        nodes: [{ ...item, ...override }],
      }),
      null,
    );
  }
  const { validTeamSuggestion } = await import("../shared/teamSuggestion.mjs");
  const second = {
    ...nodes[0],
    sourceThreadId: "thread-3",
    nodeId: "next",
    workId: "other",
  };
  const entries = [item, second];
  const reply = (first) => ({
    nodes: [first, { ...second, dependsOn: ["n1"] }],
    order: ["n1", "next"],
  });
  assert.equal(
    validTeamSuggestion(entries, reply({ ...item, expert: { ...expert } })),
    true,
  );
  assert.equal(
    validTeamSuggestion(entries, reply({ ...item, priority: "low" })),
    false,
  );
  assert.equal(
    validTeamSuggestion(
      entries,
      reply({ ...item, expert: { ...expert, version: "v2" } }),
    ),
    false,
  );
});

test("a detached team/list read never subscribes its later owner to earlier authorization", async (t) => {
  const optIn = { ...read, teamWorkEventsV1: true };
  const f = await setup(t, optIn, optIn);
  f.broker.threadOwners.clear();
  const detached = await f.request(f.owner, "detached", "team/list", root);
  await f.respond(detached.id, { result: { graphs: [graph] } });
  f.broker.threadOwners.set(root.threadId, f.owner);
  const change = { ...graphRef, graphRevision: 2 };
  await f.notify(change, "team/changed");
  assert.equal(
    f.owner.messages.some((m) => m.method === "team/changed"),
    false,
  );
  const attached = await f.request(f.owner, "attached", "team/list", root);
  await f.respond(attached.id, { result: { graphs: [graph] } });
  await f.notify(change, "team/changed");
  assert.equal(
    f.owner.messages.filter((m) => m.method === "team/changed").length,
    1,
  );
});

test("finishing the original work needs a distinct negotiated capability on both endpoints", async (t) => {
  const confirmed = { ...all, teamWorkCompletionV1: true };
  const params = {
    ...graphRef,
    graphRevision: 3,
    requestId: "finish-1",
    resultId: "evidence-1",
    action: "approve_and_complete",
  };
  for (const [offer, supported] of [
    [all, confirmed],
    [confirmed, all],
    [{ ...confirmed, teamWorkReviewV1: false }, confirmed],
    [confirmed, { ...confirmed, teamWorkRunV1: false }],
  ]) {
    const f = await setup(t, offer, supported);
    assert.notEqual(f.caps.teamWorkCompletionV1, true);
    assert.equal(
      await f.request(f.owner, 99, "team/review/record", params),
      null,
    );
  }
  const f = await setup(t, confirmed, confirmed);
  assert.equal(f.caps.teamWorkCompletionV1, true);
  const submitted = await f.request(f.owner, 100, "team/review/record", params);
  assert.deepEqual(submitted.params, params);
  await f.respond(submitted.id, {
    error: {
      code: -32602,
      message: "team_completion_blocked",
      data: { path: "/private/original" },
    },
  });
  assert.deepEqual(f.owner.messages.at(-1).error, {
    code: -32602,
    message: "team_completion_blocked",
  });
});

test("only recognized pre-commit errors are visible to the authenticated owner", async (t) => {
  const f = await setup(t);
  for (const [message, expected] of [
    ["team_expert_unavailable", "team_expert_unavailable"],
    ["team_independent_review_required", "team_independent_review_required"],
    ["team_executor_changed", "team_executor_changed"],
    ["stale_draft", "stale_draft"],
    ["stale_revision", "stale_revision"],
    ["stale_draft: private content", "Team work request rejected"],
  ]) {
    const attempted = await f.request(f.owner, message, "team/start", {
      ...graphRef,
      graphRevision: 1,
      requestId: "start",
    });
    await f.respond(attempted.id, {
      error: { code: -32602, message, data: { secret: "private" } },
    });
    assert.deepEqual(f.owner.messages.at(-1).error, {
      code: -32602,
      message: expected,
    });
  }
});

test("execution observations are opt-in and must belong to a verified attempt", async (t) => {
  const opted = { ...read, teamWorkExecutionV1: true };
  const attempt = {
    nodeId: "n1",
    attemptId: "original",
    generation: 1,
    state: "verified",
  };
  const execution = {
    adapter: "codex",
    model: "fixture",
    sequence: 4,
    sourceDigest: "b".repeat(64),
  };
  for (const [offer, support, visible] of [
    [read, opted, false],
    [opted, read, false],
    [opted, opted, true],
  ]) {
    const f = await setup(t, offer, support);
    assert.equal(f.caps.teamWorkExecutionV1 === true, visible);
    const reply = async (record, state = "verified") => {
      const frame = await f.request(
        f.owner,
        f.owner.messages.length + 98,
        "team/attempts",
        graphRef,
      );
      await f.respond(frame.id, {
        result: {
          graph: {
            ...graph,
            state: "waiting_review",
            resultId: "c".repeat(64),
            attempts: [{ ...attempt, state, execution: record }],
          },
        },
      });
      return f.owner.messages.at(-1);
    };
    assert.deepEqual(
      (await reply(execution)).result?.graph?.attempts[0],
      visible ? { ...attempt, execution } : attempt,
    );
    const known = { ...execution, usage: { inputTokens: 4, outputTokens: 8 } };
    assert.deepEqual(
      (await reply(known)).result?.graph?.attempts[0].execution,
      visible ? known : undefined,
    );
    for (const bad of [
      { ...known, sourceDigest: "bad" },
      { ...known, sequence: 0 },
      { ...known, usage: { inputTokens: 2 } },
      { ...known, secret: "unauthorized" },
      { ...known, usage: { inputTokens: 2, outputTokens: -1 } },
    ]) {
      assert.equal((await reply(bad)).error.code, -32603);
    }
    assert.equal((await reply(known, "failed")).error.code, -32603);
  }
});

const siteCaps = { ...all, teamWorkSiteV1: true };
const siteRequest = {
  ...graphRef,
  graphRevision: 11,
  nodeId: "n1",
  attemptId: "run",
  worktreeId: "workspace",
};
const siteChange = {
  ...siteRequest,
  expectedToken: "a".repeat(64),
  requestId: "take",
};
const siteGraph = {
  ...graph,
  graphRevision: 11,
  state: "waiting_review",
  resultId: "digest",
  attempts: [
    { nodeId: "n1", attemptId: "run", generation: 1, state: "verified" },
  ],
};
const site = {
  graphId: "graph-1",
  graphRevision: 11,
  nodeId: "n1",
  attemptId: "run",
  worktreeId: "workspace",
  options: [{ worktreeId: "workspace", label: "sample" }],
  history: [],
  head: "a".repeat(40),
  branch: "feature",
  token: "a".repeat(64),
  dirty: false,
  files: [],
  diff: "",
  truncated: false,
};
const liveSite = {
  graph: { ...siteGraph, state: "paused", graphRevision: 12 },
  operation: { ...operation, method: "team/site/take", requestId: "take" },
  session_id: "terminal-1",
  testPort: 34444,
};

test("team site capabilities require a verified local target, both peers and the original thread owner", async (t) => {
  for (const [client, host, transport] of [
    [read, siteCaps, "local"],
    [siteCaps, all, "local"],
    [siteCaps, siteCaps, "ssh"],
    [siteCaps, siteCaps, "http"],
    [siteCaps, { ...siteCaps, teamExecutorCodexV1: true }, "local"],
  ]) {
    const f = await setup(t, client, host, transport);
    assert.notEqual(f.caps.teamWorkSiteV1, true);
    assert.equal(
      await f.request(f.owner, 3, "team/site/take", siteChange),
      null,
    );
  }
  const f = await setup(t, siteCaps, siteCaps);
  assert.equal(f.caps.teamWorkSiteV1, true);
  for (const invalid of [
    { path: "/tmp" },
    { command: "command" },
    { port: 8080 },
    { expectedToken: "wrong" },
    { attemptId: "../bad" },
  ]) {
    assert.equal(
      await f.request(f.owner, 4, "team/site/take", {
        ...siteChange,
        ...invalid,
      }),
      null,
    );
  }
  f.broker.threadOwners.delete(root.threadId);
  assert.equal(
    await f.request(f.owner, 5, "team/site/read", siteRequest),
    null,
  );
});

test("site evidence is bound to an attempt, revision, worktree and bounded content", async (t) => {
  const f = await setup(t, siteCaps, siteCaps);
  for (const [i, bad] of [
    null,
    { graphRevision: 12 },
    { worktreeId: "other" },
    { attemptId: "past" },
    { token: "fake" },
    { files: ["name\nnew"] },
    { diff: "x".repeat(85000) },
    { options: [] },
    { secret: "must not leave" },
  ].entries()) {
    const req = await f.request(f.owner, i + 10, "team/site/read", siteRequest);
    assert.ok(req);
    await f.respond(req.id, {
      result: { graph: siteGraph, operation, site: { ...site, ...bad } },
    });
    const result = f.owner.messages.at(-1);
    if (bad) assert.equal(result.error?.code, -32603);
    else assert.deepEqual(result.result?.site, site);
  }
});

test("handoff replies grant one owned terminal and replay never transfers it to another client", async (t) => {
  const f = await setup(t, siteCaps, siteCaps);
  const req = await f.request(f.owner, 22, "team/site/take", siteChange);
  assert.ok(req);
  await f.respond(req.id, { result: liveSite });
  assert.deepEqual(f.owner.messages.at(-1).result, liveSite);
  assert.equal(f.broker.resourceOwners.get("terminal\0terminal-1"), f.owner);
  const peer = f.client("second-owner");
  await f.request(peer, 23, "initialize", f.init);
  f.broker.threadOwners.set(root.threadId, peer);
  assert.equal(
    await f.request(peer, 24, "terminal/write", {
      session_id: "terminal-1",
      data: "x",
    }),
    null,
  );
  const replay = await f.request(peer, 25, "team/site/take", siteChange);
  assert.ok(replay);
  const receipt = { graph: liveSite.graph, operation: liveSite.operation };
  await f.respond(replay.id, { result: receipt });
  assert.deepEqual(peer.messages.at(-1).result, receipt);
  assert.equal(f.broker.resourceOwners.get("terminal\0terminal-1"), f.owner);
  const forged = await f.request(peer, 26, "team/site/take", siteChange);
  await f.respond(forged.id, { result: liveSite });
  assert.equal(peer.messages.at(-1).error?.code, -32034);
  assert.equal(f.broker.resourceOwners.get("terminal\0terminal-1"), f.owner);
});

test("losing the thread while a handoff is being admitted closes only the new terminal", async (t) => {
  const f = await setup(t, siteCaps, siteCaps);
  const req = await f.request(f.owner, 40, "team/site/take", siteChange);
  assert.ok(req);
  f.broker.threadOwners.delete(root.threadId);
  await f.respond(req.id, { result: liveSite });
  assert.equal(f.owner.messages.at(-1).error?.code, -32034);
  assert.equal(f.broker.liveTerminals.has("terminal-1"), false);
  assert.equal(f.broker.resourceOwners.has("terminal\0terminal-1"), false);
  const stops = f.requests.filter((r) => r.method === "terminal/close");
  assert.deepEqual(
    stops.map((s) => s.params),
    [{ session_id: "terminal-1" }],
  );
});

test("manual terminal is private to the original project connection and is closed on detach", async (t) => {
  const f = await setup(t, siteCaps, siteCaps);
  const req = await f.request(f.owner, 50, "team/site/take", siteChange);
  await f.respond(req.id, { result: liveSite });
  const peer = f.client("unrelated");
  await f.request(peer, 51, "initialize", f.init);
  const listing = await f.request(peer, 52, "terminal/list", {});
  await f.respond(listing.id, {
    result: {
      sessions: [
        { session_id: "terminal-1", cwd: "/private" },
        { session_id: "legacy", cwd: "/ordinary" },
      ],
    },
  });
  assert.deepEqual(peer.messages.at(-1).result.sessions, [
    { session_id: "legacy", cwd: "/ordinary" },
  ]);
  f.broker.threadOwners.set(root.threadId, peer);
  const before = f.owner.messages.length;
  await f.notify(
    { session_id: "terminal-1", data: "private-output", sequence: 1 },
    "terminal/output",
  );
  assert.equal(f.owner.messages.length, before);
  assert.equal(
    await f.request(f.owner, 53, "terminal/write", {
      session_id: "terminal-1",
      data: "stale",
    }),
    null,
  );
  f.broker.detach(f.owner);
  assert.equal(
    f.requests.filter(
      (r) =>
        r.method === "terminal/close" && r.params.session_id === "terminal-1",
    ).length,
    1,
  );
  assert.equal(
    await f.request(peer, 54, "terminal/attach", { session_id: "terminal-1" }),
    null,
  );
  assert.equal(f.broker.liveTerminals.has("terminal-1"), true);
  await f.notify({ session_id: "terminal-1", exit_code: 0 }, "terminal/exit");
  assert.equal(f.broker.liveTerminals.has("terminal-1"), false);
});

test("executor identity is confirmed before every new launch and cannot authorize controls", async (t) => {
  const support = { ...all, teamWorkExecutorV1: true };
  const f = await setup(t, support, support);
  const view = {
    graphId: graph.graphId,
    graphRevision: graph.graphRevision,
    program: "native",
    platform: "linux",
    status: "configured",
    sessionResume: false,
    tools: false,
    models: [{ nodeId: "n1", provider: "local", model: "reporter" }],
    token: "a".repeat(64),
  };
  for (const [i, bad] of [
    null,
    { tools: true },
    { sessionResume: true },
    { token: null },
    { credential: "never" },
    { graphRevision: 9 },
    { models: [] },
    { models: [{ ...view.models[0], nodeId: "other" }] },
    { models: [{ ...view.models[0], provider: "https://example.invalid" }] },
  ].entries()) {
    const req = await f.request(
      f.owner,
      1000 + i,
      "team/executor/read",
      graphRef,
    );
    assert.ok(req);
    await f.respond(req.id, {
      result: { graph, operation, executor: { ...view, ...bad } },
    });
    if (bad) assert.equal(f.owner.messages.at(-1).error?.code, -32603);
    else assert.deepEqual(f.owner.messages.at(-1).result.executor, view);
  }
  const launch = { ...graphRef, requestId: "launch", graphRevision: 1 };
  for (const [method, extra] of [
    ["team/start", {}],
    ["team/control", { action: "resume" }],
    ["team/retry", { nodeId: "n1", attemptId: "run" }],
  ]) {
    assert.equal(
      await f.request(f.owner, 20, method, { ...launch, ...extra }),
      null,
    );
    assert.ok(
      await f.request(f.owner, 21, method, {
        ...launch,
        ...extra,
        executorToken: view.token,
      }),
    );
  }
  assert.equal(
    await f.request(f.owner, 22, "team/control", {
      ...control,
      executorToken: view.token,
    }),
    null,
  );
  assert.ok(await f.request(f.owner, 23, "team/control", control));
  const old = await setup(t, all, support);
  assert.equal(await old.request(old.owner, 25, "team/start", launch), null);
  assert.ok(await old.request(old.owner, 26, "team/control", control));
});

test("uncertain attempt diagnostics are bounded, optional and never relabeled as evidence", async (t) => {
  const capabilities = { ...all, teamWorkExecutionV1: true };
  for (const [offer, shown] of [
    [capabilities, true],
    [all, false],
  ]) {
    const f = await setup(t, offer, capabilities);
    const read = async (row) => {
      const req = await f.request(
        f.owner,
        f.owner.messages.length + 2000,
        "team/read",
        graphRef,
      );
      await f.respond(req.id, {
        result: {
          graph: {
            ...siteGraph,
            state: "needs_reconciliation",
            attempts: [
              { ...siteGraph.attempts[0], state: "uncertain", ...row },
            ],
          },
          operation,
        },
      });
      return f.owner.messages.at(-1);
    };
    const ok = await read({ uncertainty: "stream_interrupted" });
    assert.equal(
      ok.result.graph.attempts[0].uncertainty,
      shown ? "stream_interrupted" : undefined,
    );
    assert.equal(
      (await read({ uncertainty: "deadline", state: "verified" })).error.code,
      -32603,
    );
    assert.equal(
      (await read({ uncertainty: "untrusted message" })).error.code,
      -32603,
    );
  }
});

const integrationCaps = { ...all, teamWorkIntegrationV1: true };
const sources = ["a", "b"].map((key) => ({
  nodeId: key,
  attemptId: "attempt-" + key,
  worktreeId: "tree-" + key,
}));
const joined = {
  ...graph,
  graphRevision: 8,
  state: "waiting_review",
  resultId: "e".repeat(64),
  nodes: sources.map(({ nodeId }) => ({
    nodeId,
    workId: "work-" + nodeId,
    sourceThreadId: "thread-" + nodeId,
    dependsOn: [],
  })),
  attempts: sources.map(({ nodeId, attemptId }) => ({
    nodeId,
    attemptId,
    state: "verified",
    generation: 1,
  })),
};
const makeCandidate = () => ({
  graphId: joined.graphId,
  resultId: joined.resultId,
  id: "f".repeat(64),
  requestId: "checks",
  base: "main",
  baseCommit: "0".repeat(40),
  tree: "c".repeat(40),
  test: "source.test.js",
  state: "verified",
  notes: [],
  conflicts: [],
  parts: sources.map((source) => ({
    source,
    branch: "work-" + source.nodeId,
    commit: source.nodeId.repeat(40),
    ranges: [{ path: source.nodeId, line: 1, count: 2 }],
  })),
  checks: ["a", "b", "c"].map((key) => ({
    revision: key.repeat(40),
    matched: 1,
    passed: true,
    reason: "passed",
    exitCode: 0,
    failures: 0,
    skipped: 0,
    cancelled: 0,
    todo: 0,
    outputSha256: "d".repeat(64),
    diagnosticSha256: "1".repeat(64),
  })),
});
test("only the original local runtime may run the reviewed test on two managed sources", async (t) => {
  const request = {
    ...graphRef,
    graphRevision: 8,
    sources,
    requestId: "checks",
    candidateId: "f".repeat(64),
  };
  for (const [offer, support, transport] of [
    [all, integrationCaps, "local"],
    [integrationCaps, all, "local"],
    [integrationCaps, integrationCaps, "ssh"],
    [integrationCaps, integrationCaps, "http"],
  ]) {
    const f = await setup(t, offer, support, transport);
    assert.notEqual(f.caps.teamWorkIntegrationV1, true);
    assert.equal(
      await f.request(f.owner, 2, "team/integration/check", request),
      null,
    );
  }
  const f = await setup(t, integrationCaps, integrationCaps);
  assert.equal(f.caps.teamWorkIntegrationV1, true);
  for (const bad of [
    { sources: [sources[0], sources[0]] },
    { command: "not allowed" },
    { candidateId: "not-a-digest" },
    { sources: [sources[0], { ...sources[1], worktreeId: "workspace" }] },
    { test: "../untrusted" },
  ]) {
    assert.equal(
      await f.request(f.owner, 7, "team/integration/check", {
        ...request,
        ...bad,
      }),
      null,
    );
  }
  const allowed = await f.request(
    f.owner,
    9,
    "team/integration/check",
    request,
  );
  assert.ok(allowed);
  await f.respond(allowed.id, {
    result: {
      graph: joined,
      candidate: makeCandidate(),
      operation: {
        ...operation,
        requestId: "checks",
        method: "team/integration/check",
      },
    },
  });
  assert.equal(f.owner.messages.at(-1).result?.candidate.state, "verified");
  f.broker.threadOwners.delete(root.threadId);
  assert.equal(
    await f.request(f.owner, 10, "team/integration/read", graphRef),
    null,
  );
});

test("a passing branch cannot replace a missing combined result or an earlier review revision", async (t) => {
  const f = await setup(t, integrationCaps, integrationCaps);
  const read = async (candidate) => {
    const req = await f.request(
      f.owner,
      f.owner.messages.length + 60,
      "team/integration/read",
      graphRef,
    );
    assert.ok(req);
    await f.respond(req.id, {
      result: {
        graph: joined,
        operation,
        history: [candidate],
        worktrees: sources.map((s) => ({
          worktreeId: s.worktreeId,
          label: "checkout",
        })),
      },
    });
    return f.owner.messages.at(-1);
  };
  assert.equal(
    (await read(makeCandidate())).result?.history[0].checks.length,
    3,
  );
  for (const change of [
    (c) => {
      c.checks[2].matched = 0;
    },
    (c) => {
      c.checks[1].failures = 1;
    },
    (c) => {
      c.checks[2].revision = c.parts[0].commit;
    },
    (c) => {
      c.checks[2].skipped = 1;
    },
    (c) => {
      c.checks.pop();
    },
    (c) => {
      c.parts[1].source = { ...c.parts[0].source };
    },
    (c) => {
      c.checks[2].outputSha256 = "fake";
    },
    (c) => {
      c.parts[0].ranges[0].path = "../outside";
    },
    (c) => {
      c.parts[0].source = { ...c.parts[0].source, attemptId: "past" };
    },
    (c) => {
      c.notes = [
        {
          requestId: "note",
          attemptId: "attempt-a",
          path: "b",
          line: 1,
          text: "wrong source",
        },
      ];
    },
    (c) => {
      c.state = "accepted";
      c.approvalId = "claimed";
    },
    (c) => {
      c.resultId = "a".repeat(64);
    },
    (c) => {
      c.secret = "must be rejected";
    },
  ]) {
    const candidate = structuredClone(makeCandidate());
    change(candidate);
    assert.equal((await read(candidate)).error?.code, -32603);
  }
});

test("only an explicitly negotiated owner can retain a reviewed merge, and the response must match approval", async (t) => {
  const next = { ...integrationCaps, teamWorkRetentionV1: true };
  const method = "team/integration/retain";
  const p = {
    ...graphRef,
    graphRevision: 10,
    candidateId: "f".repeat(64),
    requestId: "keep",
    checkRequestId: "checks",
    approvalId: "accept",
    token: "d".repeat(64),
  };
  for (const [offer, server, transport] of [
    [next, integrationCaps, "local"],
    [integrationCaps, next, "local"],
    [next, next, "ssh"],
    [next, next, "http"],
    [{ ...next, teamWorkIntegrationV1: false }, next, "local"],
  ]) {
    const f = await setup(t, offer, server, transport);
    assert.notEqual(f.caps.teamWorkRetentionV1, true);
    assert.equal(await f.request(f.owner, 1, method, p), null);
  }
  const f = await setup(t, next, next);
  assert.equal(f.caps.teamWorkRetentionV1, true);
  for (const other of [
    { branch: "main" },
    { token: "x" },
    { approvalId: "" },
    { commit: "e".repeat(40) },
    { command: "not allowed" },
  ]) {
    assert.equal(await f.request(f.owner, 4, method, { ...p, ...other }), null);
  }
  const candidate = {
    ...makeCandidate(),
    base: "kcoder/integration/review",
    state: "accepted",
    approvalId: "accept",
  };
  const retention = {
    threadId: p.threadId,
    candidateId: p.candidateId,
    worktreeId: "dedicated",
    base: "main",
    branch: candidate.base,
    token: p.token,
    state: "stored",
    requestId: p.requestId,
    commit: "9".repeat(40),
  };
  const receive = async (delta) => {
    const req = await f.request(f.owner, 9, method, p);
    assert.ok(req);
    await f.respond(req.id, {
      result: {
        graph: { ...joined, graphRevision: 11, state: "completed" },
        candidate,
        operation: { ...operation, method, requestId: p.requestId },
        retention: { ...retention, ...delta },
      },
    });
    return f.owner.messages.at(-1);
  };
  assert.deepEqual((await receive({})).result?.retention, retention);
  for (const bad of [
    { branch: "main" },
    { threadId: "peer" },
    { candidateId: "0".repeat(64) },
    { token: "0".repeat(64) },
    { commit: null },
    { commit: candidate.tree },
    { requestId: "other" },
    { path: "/private" },
    { state: "ready" },
  ]) {
    assert.equal((await receive(bad)).error?.code, -32034);
  }
});

test("capacity disclosures require the attached account and consistent original attempt prices", async (t) => {
  const caps = { ...all, teamWorkCapacityV1: true };
  for (const [offer, server, transport] of [
    [all, caps, "local"],
    [caps, all, "local"],
    [caps, caps, "ssh"],
  ]) {
    const f = await setup(t, offer, server, transport);
    assert.notEqual(f.caps.teamWorkCapacityV1, true);
    assert.equal(
      await f.request(f.owner, 13, "team/capacity/read", graphRef),
      null,
    );
  }
  const f = await setup(t, caps, caps);
  assert.equal(f.caps.teamWorkCapacityV1, true);
  assert.equal(
    await f.request(f.owner, 13, "team/capacity/read", {
      ...graphRef,
      account: "peer",
    }),
    null,
  );
  const read = async (change) => {
    const id = f.owner.messages.length + 20;
    const request = await f.request(
      f.owner,
      id,
      "team/capacity/read",
      graphRef,
    );
    assert.ok(request);
    const counter = () => ({ slots: 2, budget: 6, used: 2, active: 0 });
    const data = {
      graphId: joined.graphId,
      graphRevision: joined.graphRevision,
      reason: "approval",
      waiting: 0,
      approvals: 1,
      unresolved: 0,
      account: counter(),
      machine: counter(),
      project: counter(),
      roles: [{ role: null, usage: counter() }],
      meters: [
        {
          provider: "inside",
          model: "test",
          attemptId: joined.attempts[0].attemptId,
          automatic: false,
          price: {
            currency: "USD",
            version: "v1",
            observedAt: 100,
            validUntil: 101,
            inputMicrosPerMillion: 1000000,
            outputMicrosPerMillion: 2000000,
          },
          usage: { inputTokens: 7, outputTokens: 5 },
          estimatedMicros: 17,
        },
      ],
    };
    change?.(data);
    await f.respond(request.id, {
      result: { graph: joined, operation, capacity: data },
    });
    return f.owner.messages.at(-1);
  };
  assert.equal((await read()).result.capacity.meters[0].estimatedMicros, 17);
  assert.equal(
    (
      await read((v) => {
        v.meters[0].usage = null;
        v.meters[0].estimatedMicros = null;
      })
    ).result.capacity.meters[0].estimatedMicros,
    null,
  );
  for (const change of [
    (v) => v.graphRevision++,
    (v) => v.project.used++,
    (v) => (v.project.active = 2),
    (v) => v.roles.push(v.roles[0]),
    (v) => (v.machine.slots = 0),
    (v) => (v.approvals = 0),
    (v) => (v.reason = "made-up"),
    (v) => (v.meters[0].usage = null),
    (v) => (v.meters[0].attemptId = "other"),
    (v) => (v.meters[0].estimatedMicros = 0),
    (v) => (v.meters[0].price.currency = "test"),
    (v) => (v.meters[0].price.version = ""),
    (v) => v.meters.push(v.meters[0]),
    (v) => (v.meters[0].provider = "https://private.invalid"),
    (v) => (v.token = "secret"),
  ])
    assert.equal((await read(change)).error?.code, -32603);
  f.broker.threadOwners.delete(root.threadId);
  assert.equal(
    await f.request(f.owner, 99, "team/capacity/read", graphRef),
    null,
  );
});

test("only the original local session may inspect or assign a graded case, with no raw source input", async (t) => {
  const latest = { ...all, teamWorkPolicyV1: true, teamWorkFeedbackV1: true };
  const method = "team/feedback/assign";
  const spec = {
    issue: "login",
    sources: ["F01", "F02"],
    sourceDigest: "b".repeat(64),
    grade: "P1",
    implement: "alpha",
    review: "beta",
    path: "src/login.ts",
    line: 2,
    fileDigest: "c".repeat(64),
  };
  const input = {
    ...graphRef,
    graphRevision: 1,
    requestId: "feedback-" + "a".repeat(64),
    spec,
  };
  for (const [offer, support, transport] of [
    [all, latest, "local"],
    [latest, all, "local"],
    [latest, latest, "ssh"],
    [{ ...latest, teamWorkPolicyV1: false }, latest, "local"],
  ]) {
    const f = await setup(t, offer, support, transport);
    assert.notEqual(f.caps.teamWorkFeedbackV1, true);
    assert.equal(await f.request(f.owner, 2, method, input), null);
  }
  const f = await setup(t, latest, latest);
  assert.equal(f.caps.teamWorkFeedbackV1, true);
  for (const extra of [
    { code: "raw" },
    { line: 0 },
    { sources: ["F02", "F01"] },
    { sources: ["F01", "F01"] },
    { path: "../login.ts" },
    { review: "alpha" },
    { grade: "P8" },
    { issue: "123456789" },
  ])
    assert.equal(
      await f.request(f.owner, f.owner.messages.length + 2, method, {
        ...input,
        spec: { ...spec, ...extra },
      }),
      null,
    );
  const assigned = {
    ...graph,
    graphId: "linked",
    title: "[P1][login] F01, F02",
    nodes: [
      { ...nodes[0], nodeId: "implement", priority: "high" },
      {
        ...nodes[0],
        nodeId: "review",
        workId: "work-3",
        sourceThreadId: "thread-3",
        priority: "high",
        dependsOn: ["implement"],
      },
    ],
  };
  const op = {
    ...operation,
    method,
    requestId: input.requestId,
    graphId: assigned.graphId,
  };
  const request = await f.request(f.owner, 30, method, input);
  assert.ok(request);
  await f.respond(request.id, { result: { graph: assigned, operation: op } });
  assert.equal(f.owner.messages.at(-1).result?.graph.graphId, "linked");
  const assignment = {
    parentId: graph.graphId,
    parentRevision: 1,
    base: "c".repeat(40),
    reviewer: "verifier",
    reviewerKey: "e".repeat(64),
    spec,
  };
  const page = {
    graphId: "linked",
    graphRevision: 1,
    head: assignment.base,
    current: true,
    challenge: null,
    record: { assignment, receipt: null },
  };
  const read = { ...root, graphId: "linked" };
  const inspect = async (mutate, detach = false) => {
    const req = await f.request(
      f.owner,
      f.owner.messages.length + 40,
      "team/feedback/read",
      read,
    );
    assert.ok(req);
    const result = structuredClone({
      graph: assigned,
      operation: op,
      feedback: page,
    });
    mutate?.(result.feedback);
    if (detach) f.broker.threadOwners.clear();
    await f.respond(req.id, { result });
    return f.owner.messages.at(-1);
  };
  assert.deepEqual((await inspect()).result?.feedback, page);
  for (const change of [
    (v) => (v.graphId = "other"),
    (v) => v.graphRevision++,
    (v) => (v.challenge = "opaque"),
    (v) => (v.record.assignment.spec.path = ".git/config"),
    (v) => (v.record.assignment.spec.raw = "code"),
  ])
    assert.equal((await inspect(change)).error?.code, -32603);
  assert.equal((await inspect(undefined, true)).error?.code, -32603);
  assert.equal(await f.request(f.owner, 58, "team/feedback/read", read), null);
});

test("library search receipts are bounded by graph, current permissions, scope and live grant", async (t) => {
  const latest = { ...all, teamWorkKnowledgeV1: true, teamWorkLibraryV1: true };
  const read = {
    ...graphRef,
    graphRevision: joined.graphRevision,
    audience: "team",
    query: "login",
  };
  for (const [offer, support, transport] of [
    [all, latest, "local"],
    [latest, all, "local"],
    [latest, latest, "ssh"],
  ]) {
    const f = await setup(t, offer, support, transport);
    assert.notEqual(f.caps.teamWorkLibraryV1, true);
    assert.equal(await f.request(f.owner, 2, "team/library/read", read), null);
  }
  const f = await setup(t, latest, latest);
  assert.equal(f.caps.teamWorkLibraryV1, true);
  const spec = { topic: "login", version: "v1", days: 7, audience: "team" };
  const now = Math.floor(Date.now() / 1000);
  const cite = {
    id: "1".repeat(64),
    graphId: "original",
    sourceRevision: 9,
    workId: "source",
    threadId: "owner",
    nodeId: "node",
    attemptId: "result",
    resultId: "e".repeat(64),
    author: "account",
    grantedAt: now,
    expiresAt: now + 7 * 86400,
    spec,
  };
  const library = {
    graphId: joined.graphId,
    graphRevision: joined.graphRevision,
    audience: "team",
    partial: false,
    evidenceId: null,
    hits: [{ citation: cite, text: "Evidence", conflicting: false }],
  };
  const reply = async (request, mutate, detach = false) => {
    const req = await f.request(
      f.owner,
      f.owner.messages.length + 2,
      "team/library/read",
      request,
    );
    assert.ok(req);
    const result = structuredClone({ graph: joined, operation, library });
    mutate?.(result.library);
    if (detach) f.broker.threadOwners.clear();
    await f.respond(req.id, { result });
    return f.owner.messages.at(-1);
  };
  assert.deepEqual((await reply(read)).result.library, library);
  for (const change of [
    (l) => l.graphRevision++,
    (l) => l.hits.push(l.hits[0]),
    (l) => (l.hits[0].text = "long".repeat(50)),
    (l) => (l.hits[0].citation.spec.audience = "personal"),
    (l) => (l.hits[0].citation.expiresAt = now - 1),
    (l) => (l.hits[0].citation.spec.version = ""),
    (l) => (l.hits[0].citation.author = ""),
    (l) => (l.hits[0].unsafe = "unknown"),
  ]) {
    assert.equal((await reply(read, change)).error?.code, -32603);
  }
  const evidence = { ...read, query: "", evidenceId: cite.id };
  assert.equal((await reply(evidence)).error?.code, -32603);
  const detail = (text) => reply(evidence, (page) => {
    page.evidenceId = cite.id;
    page.hits[0].text = text;
  });
  assert.equal((await detail(fullReport)).result.library.hits[0].text, fullReport);
  assert.equal((await detail(fullReport + "!")).error?.code, -32603);
  assert.equal(
    (await reply(evidence, (l) => (l.evidenceId = cite.id))).result.library
      .hits[0].text,
    "Evidence",
  );
  const save = {
    ...graphRef,
    graphRevision: joined.graphRevision,
    requestId: "release",
    resultId: joined.resultId,
    nodeId: "a",
    attemptId: "attempt-a",
    spec,
  };
  for (const invalid of [
    { author: "forged" },
    { spec: { ...spec, days: 31 } },
    { spec: { ...spec, audience: "world" } },
    { nodeId: ".." },
  ])
    assert.equal(
      await f.request(f.owner, 15, "team/library/save", {
        ...save,
        ...invalid,
      }),
      null,
    );
  assert.equal((await reply(read, undefined, true)).error?.code, -32603);
});

test("project notes require live local ownership, matching revisions and unforgeable authors",async t=>{
  const caps = {...all,teamWorkCreateV1:true,teamWorkPrepareV1:true,teamWorkDeferredMembersV1:true,
    teamWorkKnowledgeV1:true,teamWorkLibraryV1:true,teamWorkNotebookV1:true};
  const data={...graphRef,workId:"team-project-qa",graphRevision:1};
  const add={...data,requestId:"note-1",revision:0,change:{action:"add",kind:"decision",title:"Decision",body:"Interface v1"}};
  const update="team/notebook/update";
  for (const [support,transport] of [[{...caps,teamWorkNotebookV1:false},"local"],[{...caps,teamWorkLibraryV1:false},"local"],[caps,"ssh"]]){
    const f=await setup(t,caps,support,transport);
    assert.notEqual(f.caps.teamWorkNotebookV1,true);
    assert.equal(await f.request(f.owner,"denied",update,add),null);
  }
  const f=await setup(t,caps,caps);
  assert.equal(f.caps.teamWorkNotebookV1,true);
  for(const change of [{...add.change,authorNodeId:"a"},{...add.change,body:" "},{...add.change,body:"大".repeat(11000)}]){
    assert.equal(await f.request(f.owner,"bad",update,{...add,change}),null);
  }
  const page={graphId:data.graphId,graphRevision:1,revision:1,requestId:add.requestId,
    notes:[{id:"note-1",authorNodeId:null,title:"Decision",kind:"decision",body:"Interface v1",createdAtMs:10}],
    sources:{memberRead:true,memberWrite:true,published:false,wikiLibraries:[],serverScopes:[]}};
  const sent=await f.request(f.owner,"add",update,add);
  await f.respond(sent.id,{result:page});
  assert.deepEqual(f.owner.messages.at(-1).result,page);
  for (const patch of [{requestId:"other"},{revision:0},{graphId:"other"}]){
    const retry=await f.request(f.owner,"retry",update,add);
    await f.respond(retry.id,{result:{...page,...patch}});
    assert.equal(f.owner.messages.at(-1).error.code,-32034);
  }
  const query=await f.request(f.owner,"read","team/notebook/read",data);
  f.broker.threadOwners.delete(data.threadId);
  await f.respond(query.id,{result:{...page,requestId:null}});
  assert.equal(f.owner.messages.at(-1).result,undefined);
});

test("a single verified artifact never supplies full review or device evidence", async (t) => {
  const cap = { ...read, teamArtifactReadV1: true };
  const method = "team/artifact/read";
  const key = { nodeId: "n1", attemptId: "a1", generation: 1 };
  const params = { ...graphRef, graphRevision: 3, ...key };
  const artifact = {
    ...key,
    text: "abc",
    sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    integrity: "verified",
    review: "unreviewed",
  };
  const partial = {
    ...graph,
    graphRevision: 3,
    state: "needs_reconciliation",
    nodes: [...nodes, { nodeId: "n2", sourceThreadId: "thread-3", workId: "work-3", dependsOn: [] }],
    attempts: [
      { ...key, state: "verified" },
      { nodeId: "n2", attemptId: "a2", generation: 1, state: "uncertain" },
    ],
  };
  for (const [offer, support] of [[read, cap], [cap, read]]) {
    const previous = await setup(t, offer, support);
    assert.notEqual(previous.caps.teamArtifactReadV1, true);
    assert.equal(await previous.request(previous.owner, "old", method, params), null);
  }
  const f = await setup(t, cap, cap);
  assert.equal(f.caps.teamArtifactReadV1, true);
  assert.notEqual(f.caps.teamWorkReviewV1, true);
  assert.equal(await f.request(f.owner, "review", "team/result/read", graphRef), null);
  assert.equal(await f.request(f.owner, "publish", "team/knowledge/read", graphRef), null);
  for (const patch of [{ generation: 0 }, { action: "approve" }, { expectedSha256: "bad" }]) {
    assert.equal(await f.request(f.owner, "invalid", method, { ...params, ...patch }), null);
  }
  const preview = async (result, changes = {}) => {
    const sent = await f.request(f.owner, "read", method, { ...params, ...changes });
    assert.ok(sent);
    await f.respond(sent.id, { result });
    return f.owner.messages.at(-1);
  };
  const result = { graph: partial, artifact };
  assert.deepEqual((await preview(result)).result, result);
  assert.ok((await preview(result, { expectedSha256: "0".repeat(64) })).error);
  for (const patch of [
    { outputs: [] },
    { graph: { ...partial, graphRevision: 4 } },
    { graph: { ...partial, attempts: [{ ...key, state: "reported" }] } },
    { artifact: { ...artifact, text: "different" } },
    { artifact: { ...artifact, generation: 2 } },
    { artifact: { ...artifact, review: "approved" } },
    { artifact: { ...artifact, text: fullReport + "!" } },
  ]) assert.ok((await preview({ ...result, ...patch })).error);
  const inflight = await f.request(f.owner, "inflight", method, params);
  f.owner.revoke();
  await f.respond(inflight.id, { result });
  assert.ok(f.owner.messages.at(-1).error);
  assert.equal(f.owner.messages.at(-1).result, undefined);
  assert.equal(await f.request(f.owner, "revoked", method, params), null);
});

test("workspace runs and project archives require negotiated local project authority", async (t) => {
  const active = {
    ...all,
    teamWorkCreateV1: true,
    teamWorkPrepareV1: true,
    teamWorkDeferredMembersV1: true,
    teamProjectLifecycleV1: true,
    teamRunV2: true,
  };
  const address = { ...root, workId: "team-project-test" };
  const project = { ...address, graphId: "graph" };
  const start = { ...project, requestId: "start", graphRevision: 1, confirmed: true, english: false, strict: true };
  const control = { ...project, requestId: "stop", graphRevision: 1, confirmed: true, runId: "run", action: "stop" };
  const archive = { ...address, requestId: "archive", confirmed: true, archived: true };
  const status = {
    graphId: "graph", graphRevision: 1, runId: "run", state: "running", scheduled: true,
    canStart: false, canStop: true, strict: true,
    members: [{ nodeId: "a", threadId: "member", state: "running", turnId: "turn" }],
  };
  for (const [offer, support, transport] of [[active, active, "ssh"], [all, active], [active, all]]) {
    const prior = await setup(t, offer, support, transport);
    assert.notEqual(prior.caps.teamRunV2, true);
    assert.notEqual(prior.caps.teamProjectLifecycleV1, true);
    assert.equal(await prior.request(prior.owner, "start", "team/run/start", start), null);
    assert.equal(await prior.request(prior.owner, "archive", "team/project/archive", archive), null);
  }
  const f = await setup(t, active, active);
  assert.equal(f.caps.teamRunV2, true);
  assert.equal(f.caps.teamProjectLifecycleV1, true);
  const query = async (method, params, result) => {
    const sent = await f.request(f.owner, method, method, params);
    assert.ok(sent, method);
    await f.respond(sent.id, { result });
    return f.owner.messages.at(-1);
  };
  for (const [method, params] of [
    ["team/run/start", start],
    ["team/run/control", control],
    ["team/project/archive", archive],
  ]) {
    assert.equal(await f.request(f.owner, "bad", method, { ...params, confirmed: false }), null);
    assert.equal(await f.request(f.owner, "bad", method, { ...params, actor: "host" }), null);
  }
  assert.deepEqual((await query("team/run/start", start, status)).result, status);
  assert.deepEqual((await query("team/run/read", project, status)).result, status);
  assert.ok((await query("team/run/read", project, { ...status, graphId: "different" })).error);
  assert.ok((await query("team/run/control", control, { ...status, runId: "wrong" })).error);
  assert.ok((await query("team/project/archive", archive, { ...address, archived: false })).error);
  const page = { archivedWorkIds: [address.workId], restrictedWorkIds: [] };
  assert.deepEqual((await query("team/project/listArchived", address, page)).result, page);
  f.broker.threadOwners.clear();
  assert.equal(await f.request(f.owner, "detached", "team/run/control", control), null);
  assert.deepEqual((await query("team/project/listArchived", address, page)).result, page);
  const pending = await f.request(f.owner, "status", "team/run/read", project);
  f.owner.revoke();
  await f.respond(pending.id, { result: status });
  assert.ok(f.owner.messages.at(-1).error);
  assert.equal(f.owner.messages.at(-1).result, undefined);
});

test("a shared backend strips recovery projections for legacy clients and fences unnegotiated launches", async (t) => {
  const current = { ...all, teamWorkReportRecoveryV1: true };
  const attempts = [
    { nodeId: "n1", attemptId: "a1", generation: 1, state: "failed", reportFailure: "truncated" },
  ];
  const stopped = { ...graph, state: "stopped", attempts, stopRequested: true };
  const start = { ...graphRef, graphRevision: 1, requestId: "run", reportRecovery: true };
  for (const [offer, support, enabled] of [[all, current, false], [current, all, false], [current, current, true]]) {
    const f = await setup(t, offer, support);
    const req = await f.request(f.owner, "r", "team/read", graphRef);
    await f.respond(req.id, { result: { graph: stopped } });
    const result = f.owner.messages.at(-1).result.graph;
    assert.equal(result.stopRequested, enabled ? true : undefined);
    assert.equal(result.attempts[0].reportFailure, enabled ? "truncated" : undefined);
    assert.equal(result.attempts[0].state, "failed");
    assert.equal(!!await f.request(f.owner, "run", "team/start", start), enabled);
    assert.equal(await f.request(f.owner, "stop", "team/control", { ...control, reportRecovery: true }), null);
  }
});

test("a directory connection lists archived IDs while the project owner stays attached", async (t) => {
  const active = {
    ...all,
    teamWorkCreateV1: true,
    teamWorkPrepareV1: true,
    teamWorkDeferredMembersV1: true,
    teamProjectLifecycleV1: true,
  };
  const f = await setup(t, active, active);
  const peer = f.client("directory");
  await f.request(peer, "peer", "initialize", f.init);
  const address = { ...root, workId: "team-project-active" };
  const sent = await f.request(peer, "list", "team/project/listArchived", address);
  assert.ok(sent);
  const page = { archivedWorkIds: [], restrictedWorkIds: [] };
  await f.respond(sent.id, { result: page });
  assert.deepEqual(peer.messages.at(-1).result, page);
  assert.equal(f.broker.threadOwners.get(root.threadId), f.owner);
  assert.equal(await f.request(peer, "archive", "team/project/archive", {
    ...address, requestId: "archive", confirmed: true, archived: true,
  }), null);
  assert.equal(peer.messages.at(-1).error.code, -32023);
});

test("a joined project viewer reads the same run without taking its dispatch or approval ownership", async (t) => {
  const capabilities = {
    ...all,
    teamWorkCreateV1: true,
    teamWorkPrepareV1: true,
    teamWorkDeferredMembersV1: true,
    teamRunV2: true,
    teamWorkspaceLayoutV1: true,
    teamRunVerificationV1: true,
    teamArtifactReadV1: true,
    gatewaySharedThreadsV1: true,
  };
  const f = await setup(t, capabilities, capabilities);
  const reader = f.client("owner");
  await f.request(reader, "init-reader", "initialize", f.init);
  const ref = { ...root, workId: "team-project-active" };
  const view = { ...ref, graphId: "graph" };
  assert.equal(await f.request(reader, "unjoined", "team/list", ref), null);
  const resume = await f.request(reader, "resume", "thread/resume", { threadId: root.threadId });
  assert.ok(resume);
  await f.respond(resume.id, { result: { thread: { id: root.threadId } } });
  assert.ok(f.broker.sharedThreads.has(root.threadId, reader));
  const inspect = { ...view, graphRevision: 1, nodeId: "a", attemptId: "one", generation: 1 };
  for (const [method, params] of [
    ["team/list", ref], ["team/read", view], ["team/run/read", view], ["team/artifact/read", inspect],
    ["team/run/preview",view],["team/run/diff",{...view,graphRevision:1,nodeId:"a",runId:"run"}],
  ]) {
    const sent = await f.request(reader, method, method, params);
    assert.ok(sent, method);
    assert.deepEqual(sent.params, params);
    await f.respond(sent.id, { error: { code: -32602 } });
  }
  assert.equal(f.broker.threadOwners.get(root.threadId), f.owner);
  for (const method of ["team/plan/save", "team/start", "team/run/start", "team/run/control", "team/run/apply", "team/run/reconcile", "team/review/record"]) {
    assert.equal(await f.request(reader, "write", method, { ...view, requestId: "bad" }), null);
    assert.equal(reader.messages.at(-1).error.code, -32023);
  }
  const inflight = await f.request(reader, "late", "team/list", ref);
  f.broker.sharedThreads.leave(root.threadId, reader);
  await f.respond(inflight.id, { result: { graphs: [] } });
  assert.ok(reader.messages.at(-1).error);
  assert.equal(reader.messages.at(-1).result, undefined);
});

test("workspace verification is opt-in, scoped and withheld from older clients", async (t) => {
  const base = { ...all, teamWorkCreateV1:true, teamWorkPrepareV1:true, teamWorkDeferredMembersV1:true, teamRunV2:true };
  const current = { ...base, teamRunVerificationV1:true };
  const address = { ...root, workId:"team-project-work", graphId:"graph" };
  const verification = [{nodeId:"a",file:"artifacts/summary.md",command:"node check.js"}];
  const start={...address,graphRevision:4,confirmed:true,requestId:"launch",strict:false,english:true,verification};
  const value={graphId:"graph",graphRevision:4,runId:"active",state:"paused",scheduled:false,canStart:true,canStop:true,strict:false,
    members:[{nodeId:"a",threadId:"member",turnId:"turn-1",state:"completed",verification:{status:"file_missing",file:"artifacts/summary.md",command:"node check.js"}}]};
  const older=await setup(t,current,base);
  assert.equal(await older.request(older.owner,"verify","team/run/start",start),null);
  assert.ok(older.owner.messages.at(-1).error);
  const joined=await older.request(older.owner,"view","team/run/read",address);
  assert.ok(joined);
  await older.respond(joined.id,{result:value});
  const projected=older.owner.messages.at(-1).result;
  assert.equal(projected.members[0].verification,undefined);
  assert.equal(projected.canStart,false);
  const f=await setup(t,current,current);
  for (const bad of [[], [...verification,...verification], [{nodeId:"a", command:"x".repeat(513)}], [{nodeId:"a"}]]) {
    assert.equal(await f.request(f.owner,"invalid","team/run/start",{...start,verification:bad}),null);
  }
  const sent=await f.request(f.owner,"verified","team/run/start",start);
  assert.ok(sent);
  await f.respond(sent.id,{result:value});
  assert.deepEqual(f.owner.messages.at(-1).result,value);
});

test("a shared broker never upgrades a legacy caller to a verified resume", async (t) => {
  const base = { ...all, teamWorkCreateV1:true, teamWorkPrepareV1:true, teamWorkDeferredMembersV1:true, teamRunV2:true };
  const current = { ...base, teamRunVerificationV1:true };
  const request = {...root,workId:"team-project-resume",graphId:"graph",graphRevision:1,runId:"run",requestId:"confirm",confirmed:true,action:"resume_verified"};
  for (const [offer,support] of [[base,current],[current,base]]) {
    const f=await setup(t,offer,support);
    assert.equal(await f.request(f.owner,"old","team/run/control",request),null);
    assert.ok(f.owner.messages.at(-1).error);
  }
  const active=await setup(t,current,current);
  assert.ok(await active.request(active.owner,"recheck","team/run/control",request));
});

test("a mixed-version connection cannot start a layout it cannot resume", async (t) => {
  const layoutOnly = {
    ...all, teamWorkCreateV1: true, teamWorkPrepareV1: true,
    teamWorkDeferredMembersV1: true, teamRunV2: true, teamWorkspaceLayoutV1: true,
  };
  const current = { ...layoutOnly, teamRunVerificationV1: true };
  const request = {
    ...root, workId: "team-project-resume", graphId: "graph", graphRevision: 1,
    requestId: "confirm", confirmed: true,
  };
  const start = {
    ...request, strict: false, english: true,
    layout: { mode: "protected", members: [{ nodeId: "a", readOnly: false }] },
  };
  const resume = { ...request, action: "resume_scoped", runId: "run" };
  for (const [offer, support] of [[layoutOnly, current], [current, layoutOnly]]) {
    const f = await setup(t, offer, support);
    for (const [method, params] of [["team/run/start", start], ["team/run/control", resume]]) {
      assert.equal(await f.request(f.owner, method, method, params), null);
      assert.equal(f.owner.messages.at(-1).error.code, -32601);
    }
  }
  const active = await setup(t, current, current);
  assert.ok(await active.request(active.owner, "resume", "team/run/control", resume));
});

test("one project overview cannot add unrelated projects or resurrect missing rows", async (t) => {
  const base = { ...all, teamWorkCreateV1: true, teamWorkPrepareV1: true,
    teamWorkDeferredMembersV1: true, teamProjectLifecycleV1: true, teamRunV2: true };
  const full = { ...base, teamProjectOverviewV1: true };
  const method = "team/project/overview";
  const first = { ...root, workId: "team-project-one" };
  const second = { threadId: "second", workId: "team-project-two" };
  const query = { ...first, projects: [first, second] };
  for (const [offer, support] of [[base, full], [full, base]]) {
    const old = await setup(t, offer, support);
    assert.equal(await old.request(old.owner, "old", method, query), null);
  }
  const f = await setup(t, full, full);
  assert.equal(f.caps.teamProjectOverviewV1, true);
  f.broker.threadOwners.delete(first.threadId);
  for (const projects of [[], [second], [first, first],
    Array.from({ length: 33 }, (_, i) => i === 0 ? first : { threadId: "t" + i, workId: "team-project-" + i })]) {
    assert.equal(await f.request(f.owner, "invalid", method, { ...query, projects }), null);
  }
  const item = { ...first, mode: "workspace", active: true, running: 1,
    completed: 2, total: 3, attention: 0, updatedAtMs: 1800000000000 };
  for (const [index, items] of [[item], [{...item, threadId: second.threadId}], [item, item],
    [{...item, total: 2}], [{...item, mode: "future"}]].entries()) {
    const pending = await f.request(f.owner, "read-" + index, method, query);
    assert.ok(pending);
    await f.respond(pending.id, { result: { items } });
    const reply = f.owner.messages.at(-1);
    if (index === 0) assert.deepEqual(reply.result, { items: [item] });
    else assert.ok(reply.error);
    assert.equal(f.broker.threadOwners.has(first.threadId), false);
  }
});

test("strict report policy requires negotiated recovery and never leaks to an older client", async t => {
  const base = { ...all, teamWorkCreateV1: true, teamWorkPrepareV1: true,
    teamWorkDeferredMembersV1: true, teamWorkReportRecoveryV1: true };
  const current = { ...base, teamWorkReportPolicyV1: true };
  const address = { ...graphRef, workId: "team-project-r" };
  const report = { ...graph, ...address, strict: true, state: "running" };
  const start = { ...address, requestId: "start-report", graphRevision: 1, strict: true, reportRecovery: true };
  const accepted = { ...operation, method: "team/start", requestId: "start-report" };
  const old = await setup(t, current, base);
  assert.equal(await old.request(old.owner, "old", "team/start", start), null);
  const readRequest = await old.request(old.owner, "read", "team/read", address);
  assert.ok(readRequest);
  await old.respond(readRequest.id, { result: { graph: report, operation: accepted } });
  const read = old.owner.messages.at(-1).result;
  assert.ok(read?.graph);
  assert.equal(read.graph.strict, undefined);
  const active = await setup(t, current, current);
  assert.equal(active.caps.teamWorkReportPolicyV1, true);
  for (const extra of [{ reportRecovery: false }, { workId: "non-project" }, { strict: "true" }]) {
    assert.equal(await active.request(active.owner,"reject","team/start",{...start,...extra}),null);
  }
  const launched = await active.request(active.owner, "ok", "team/start", start);
  assert.ok(launched);
  await active.respond(launched.id, { result: { graph: report, operation: accepted } });
  assert.equal(active.owner.messages.at(-1).result?.graph.strict, true);
});
