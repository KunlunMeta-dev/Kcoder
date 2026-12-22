import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { mobileApiPath, sanitizeGatewayPath, sumResponseDelayMs } from "./mobile-high-latency-fault-fixture.mjs";
import { createPrivateHomeSamplesR2Network } from "./private-candidate-modules/home-samples-r2/network.mjs";

// These tests exercise the real factory with isolated routing doubles, not Browser or model behavior.
const sha256 = value => createHash("sha256").update(String(value)).digest("hex");
const epochNow = () => performance.timeOrigin + performance.now();
const round = value => Number(value.toFixed(3));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const safePath = value => sanitizeGatewayPath(new URL(value).pathname);
function safeWebSocketRouteInfo(value) {
  const url = new URL(value);
  const fingerprint = names => {
    for (const name of names) {
      const value = url.searchParams.get(name);
      if (value) return sha256(`${name}:${value}`).slice(0, 12);
    }
    return null;
  };
  return { path: sanitizeGatewayPath(url.pathname), serverFingerprint: fingerprint(["serverId", "server"]),
    channelFingerprint: fingerprint(["channelId", "channel"]), workspaceFingerprint: fingerprint(["workspaceId", "workspace"]) };
}
function createMechanism() {
  return createPrivateHomeSamplesR2Network({ APPLICATION_DELAY_TIMER_TOLERANCE_MS: 20, DEFAULT_SAMPLES: 30,
    delay, epochNow, mobileApiPath, parseFrame: JSON.parse, percentile: () => null, distribution: values => ({ count: values.length }),
    performance, round, rpcIdFingerprint: value => sha256(value).slice(0, 16), safePath, safeWebSocketRouteInfo,
    sampleCount: 1, sanitizeGatewayPath, sha256, sumResponseDelayMs,
    waitUntilPerformanceDeadline: async deadline => { while (performance.now() < deadline) await delay(Math.ceil(deadline - performance.now())); } });
}
function createPage() {
  const page = new EventEmitter();
  page.route = async (_pattern, handler) => { page.httpHandler = handler; };
  page.routeWebSocket = async (_pattern, handler) => { page.websocketHandler = handler; };
  return page;
}
const privateGateway = "SYNTHETIC_GATEWAY_PATH_SECRET";
const privateQuery = "SYNTHETIC_QUERY_SECRET";
const privateServer = "SYNTHETIC_SERVER_SECRET";
const httpUrl = `http://127.0.0.1/g/${privateGateway}/api/servers/status?token=${privateQuery}`;
const httpRequest = () => ({ url: () => httpUrl, method: () => "POST" });
const artifactsInMemory = () => {
  const artifacts = [];
  return { artifacts, redactValue: value => value, writeArtifactJson: async (name, value) => { artifacts.push({ name, value }); } };
};
function assertNoSecrets(value) {
  const serialized = JSON.stringify(value);
  for (const secret of [privateGateway, privateQuery, privateServer]) assert.equal(serialized.includes(secret), false);
}

test("model-independent actual page/route factory correlates sanitized private paths without retaining secrets", async () => {
  const mechanism = createMechanism(), ledger = mechanism.createNetworkLedger(), page = createPage();
  const storage = new Map();
  let receiveClientFrame, receiveUpstreamFrame, applicationSocket;
  class NativeWebSocket {
    constructor() { this.listeners = new Map(); applicationSocket = this; }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    send(raw) { receiveClientFrame(raw); }
  }
  const browser = { window: { WebSocket: NativeWebSocket }, location: { href: `http://127.0.0.1/g/${privateGateway}/mobile/?token=${privateQuery}` },
    sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    document: { addEventListener() {} }, MutationObserver: class { observe() {} }, performance,
    requestAnimationFrame: callback => setImmediate(callback), TextEncoder, crypto: webcrypto, URL };
  page.addInitScript = async (fn, args) => { browser.args = args; runInNewContext(`(${fn.toString()})(args)`, browser); };
  await mechanism.installPageInstrumentation(page, "owned-page");
  await mechanism.installNetworkInstrumentation(page, "owned-page", ledger, {}, {});
  const url = `ws://127.0.0.1/g/${privateGateway}/rpc?serverId=${privateServer}&channelId=channel-owned&workspaceId=workspace-owned&token=${privateQuery}`;
  const socket = new browser.window.WebSocket(url);
  page.websocketHandler({ url: () => url,
    connectToServer: () => ({ onMessage: callback => { receiveUpstreamFrame = callback; }, send() {} }),
    onMessage: callback => { receiveClientFrame = callback; }, onClose() {},
    send: raw => applicationSocket.listeners.get("message")({ data: raw, timeStamp: performance.now() }) });
  socket.send(JSON.stringify({ jsonrpc: "2.0", id: "owned-request", method: "thread/read", params: { secret: privateQuery } }));
  await receiveUpstreamFrame(JSON.stringify({ jsonrpc: "2.0", id: "owned-request", result: { secret: privateQuery } }));
  await mechanism.waitForGatewayRpcQuiescence(ledger, 1000, 0);
  const applicationEvidence = await browser.window.__phoneUxDrainApplicationWebSocketEvidence();
  ledger.applicationWebSocketConnections.push(...applicationEvidence.sockets);
  ledger.applicationWebSocketFrames.push(...applicationEvidence.frames);
  assert.equal(ledger.applicationWebSocketConnections[0].path, "/g/<private-route>/rpc");
  assert.equal(ledger.routedWebSocketConnections[0].path, ledger.applicationWebSocketConnections[0].path);
  const correlation = mechanism.correlateRpcFrames(ledger);
  assert.equal(correlation.socketPairCount, 1);
  assert.equal(correlation.matchedRequestCount, 1);
  assert.equal(correlation.matchedRouteResponseCount, 1);
  assert.equal(correlation.requestCoveragePercent, 100);
  assert.equal(correlation.responseCoveragePercent, 100);
  const debug = browser.window.__phoneUxDebug("owned-measurement");
  assert.equal(debug["owned-measurement"].url, "/g/<private-route>/mobile/");
  assertNoSecrets({ storage: [...storage], debug, applicationEvidence, correlation, summary: mechanism.summarizeNetwork(ledger), snapshot: mechanism.snapshotNetworkEvidence(ledger) });
  page.emit("close");
});

for (const failure of ["fetch", "fulfill", "fetch-and-abort", "fulfill-and-abort"]) {
  test(`model-independent actual HTTP factory records ${failure} terminal and preserves the request denominator`, async () => {
    const mechanism = createMechanism(), ledger = mechanism.createNetworkLedger(), page = createPage();
    ledger.currentStage = "fault:owned:sample-1";
    ledger.currentActionId = "owned-action";
    const control = { scenarioId: "owned-scenario" };
    await mechanism.installNetworkInstrumentation(page, "owned-page", ledger, control, {});
    const context = artifactsInMemory();
    const capture = mechanism.beginNavigationSampleCapture(ledger, [], [], 0, "hot-runtime", 1);
    const calls = { fetch: 0, fulfill: 0, abort: 0 };
    await page.httpHandler({ request: httpRequest,
      fetch: async () => {
        calls.fetch++;
        ledger.currentStage = "peer-stage"; ledger.currentActionId = "peer-action"; control.scenarioId = "peer-scenario";
        if (failure.startsWith("fetch")) throw new Error(privateQuery);
        return { status: () => 200 };
      },
      fulfill: async () => { calls.fulfill++; throw new Error(privateQuery); },
      abort: async () => { calls.abort++; if (failure.endsWith("abort")) throw new Error(privateQuery); } });
    assert.equal(calls.fetch, 1); assert.equal(calls.fulfill, failure.startsWith("fetch") ? 0 : 1); assert.equal(calls.abort, 1);
    assert.equal(ledger.pendingHttpResponses, 0);
    assert.equal(ledger.httpForwardErrors, 1);
    assert.equal(ledger.httpAbortErrors, failure.endsWith("abort") ? 1 : 0);
    const request = ledger.httpRouteRequests[0], terminal = ledger.httpRouteTerminals[0];
    assert.equal(terminal.routeRequestOrdinal, request.routeRequestOrdinal);
    assert.equal(terminal.stage, "fault:owned:sample-1");
    assert.equal(terminal.scenario, "owned-scenario"); assert.equal(terminal.actionId, "owned-action");
    assert.equal(terminal.owningPageId, "owned-page");
    assert.equal(terminal.failurePhase, failure.startsWith("fetch") ? "fetch" : "fulfill");
    assert.equal(terminal.forwardingOutcome, failure.startsWith("fulfill") ? "UNKNOWN" : "NOT_FORWARDED");
    assert.equal(terminal.abortStatus, failure.endsWith("abort") ? "FAILED" : "SUCCEEDED");
    assert.equal(terminal.captureStatus, "PARTIAL");
    const coverage = mechanism.summarizeNetwork(ledger, { scenario: "owned-scenario" }).httpRouteCoverage;
    assert.equal(coverage.status, "PARTIAL"); assert.equal(coverage.requestCount, 1); assert.equal(coverage.terminalCount, 1);
    assert.equal(coverage.failedCount, 1); assert.equal(coverage.forwardedCoveragePercent, 0);
    assert.equal(coverage.missingTerminalCount, 0);
    assert.equal(mechanism.summarizeNetwork(ledger, { scenario: "peer-scenario" }).httpRouteCoverage.status, "NOT_RUN");
    const fullCoverage = mechanism.createCoverageLedger([0], 1, [], ledger, {}, "after");
    assert.equal(fullCoverage.matrix.find(row => row.id === "http-route-terminal-coverage").status, "PARTIAL");
    await mechanism.writeNavigationSampleCheckpoint(context, ledger, capture, [], []);
    assert.equal(context.artifacts[0].value.captureStatus, "PARTIAL");
    assert.equal(context.artifacts[0].value.network.httpTerminals.length, 1);
    assert.equal(context.artifacts[0].value.network.httpRouteCoverage.requestCount, 1);
    assertNoSecrets({ summary: mechanism.summarizeNetwork(ledger), checkpoint: context.artifacts, snapshot: mechanism.snapshotNetworkEvidence(ledger) });
    page.emit("close");
  });
}

test("model-independent HTTP factory preserves peer ownership and reports failures beside successful 401 responses", async () => {
  const mechanism = createMechanism(), ledger = mechanism.createNetworkLedger(), owner = createPage(), peer = createPage();
  await mechanism.installNetworkInstrumentation(owner, "owner", ledger, { scenarioId: "owner" }, {});
  await mechanism.installNetworkInstrumentation(peer, "peer", ledger, { scenarioId: "peer", httpStatusOverrides: { "/api/servers/status": 401 } }, {});
  let releasePeer, peerAbortCount = 0;
  const peerPending = peer.httpHandler({ request: httpRequest, fetch: () => new Promise(resolve => { releasePeer = () => resolve({ status: () => 200 }); }),
    fulfill: async ({ status }) => { assert.equal(status, 401); }, abort: async () => { peerAbortCount++; } });
  await owner.httpHandler({ request: httpRequest, fetch: async () => { throw new Error(privateQuery); }, abort: async () => {} });
  owner.emit("close");
  assert.equal(ledger.pendingHttpResponses, 1); assert.equal(peerAbortCount, 0);
  ledger.currentStage = "next-stage"; ledger.currentActionId = "next-action";
  releasePeer(); await peerPending;
  assert.equal(ledger.pendingHttpResponses, 0); assert.equal(peerAbortCount, 0);
  const all = mechanism.summarizeNetwork(ledger).httpRouteCoverage;
  assert.equal(all.requestCount, 2); assert.equal(all.terminalCount, 2); assert.equal(all.forwardedCount, 1);
  assert.equal(all.failedCount, 1); assert.equal(all.forwardedCoveragePercent, 50); assert.equal(all.status, "PARTIAL");
  const peerCoverage = mechanism.summarizeNetwork(ledger, { scenario: "peer" }).httpRouteCoverage;
  assert.equal(peerCoverage.status, "PASS"); assert.equal(peerCoverage.requestCount, 1);
  assert.equal(ledger.httpResponsePathDelays[0].status, 401);
  const terminal = ledger.httpRouteTerminals.find(row => row.owningPageId === "peer");
  assert.equal(terminal.outcome, "FORWARDED"); assert.equal(terminal.abortStatus, "NOT_REQUIRED");
  assert.equal(terminal.stage, "startup"); assert.equal(terminal.actionId, null);
  assert.equal(ledger.httpResponsePathDelays[0].stage, terminal.stage);
  assert.equal(mechanism.summarizeNetwork(ledger, { requestStartIndex: 1 }).httpRouteCoverage.failedCount, 1);
  assertNoSecrets(mechanism.summarizeNetwork(ledger));
  peer.emit("close");
});

test("model-independent HTTP correlation rejects pending, missing, duplicate and orphaned success evidence", async () => {
  const mechanism = createMechanism(), ledger = mechanism.createNetworkLedger(), page = createPage();
  await mechanism.installNetworkInstrumentation(page, "owner", ledger, {}, {});
  await page.httpHandler({ request: httpRequest, fetch: async () => ({ status: () => 200 }), fulfill: async () => {} });
  assert.equal(mechanism.summarizeNetwork(ledger).httpRouteCoverage.status, "PASS");
  const terminal = ledger.httpRouteTerminals.pop();
  assert.equal(mechanism.summarizeNetwork(ledger).httpRouteCoverage.missingTerminalCount, 1);
  assert.equal(mechanism.summarizeNetwork(ledger).httpRouteCoverage.status, "PARTIAL");
  ledger.httpRouteTerminals.push(terminal, terminal);
  assert.equal(mechanism.summarizeNetwork(ledger).httpRouteCoverage.duplicateTerminalCount, 1);
  assert.equal(mechanism.summarizeNetwork(ledger).httpRouteCoverage.status, "PARTIAL");
  ledger.httpRouteTerminals.pop(); ledger.httpResponsePathDelays.length = 0;
  assert.equal(mechanism.summarizeNetwork(ledger).httpRouteCoverage.missingForwardedResponseCount, 1);
  assert.equal(mechanism.summarizeNetwork(ledger).httpRouteCoverage.status, "PARTIAL");
  page.emit("close");
});
