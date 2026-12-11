import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import { RunContext } from "./run-context.mjs";
import { assertPathWithinApprovedRoots, verifyMobileExportManifestEnvelope } from "./mobile-web-export-input.mjs";
import { createPrivateBaselineR2Measurements } from "./private-candidate-modules/baseline-r2/measurements.mjs";
import { createPrivateBaselineR2SourceInputs } from "./private-candidate-modules/baseline-r2/source-inputs.mjs";
import { createPrivateScrollR2Measurements } from "./private-candidate-modules/scroll-r2/measurements.mjs";
import { createPrivateScrollV1Helpers } from "./private-candidate-modules/scroll-v1/helpers.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const measurementFactories = [
  ["baseline-r2", createPrivateBaselineR2Measurements],
  ["scroll-r2", createPrivateScrollR2Measurements],
];

function browserRealm(t, options = {}) {
  const timers = new Set();
  const escapedErrors = [];
  const context = createContext({
    URL,
    performance,
    queueMicrotask,
    setTimeout(callback, delay) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        try {
          Promise.resolve(callback()).catch((error) => escapedErrors.push(error.message));
        } catch (error) { escapedErrors.push(error.message); }
      }, delay);
      timers.add(timer);
      return timer;
    },
  });
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    assert.deepEqual(escapedErrors, [], "browser task exceptions must reject the public dispatch Promise");
  });
  const execute = (source) => runInContext(source, context, { timeout: 1_000 });
  execute(`
    globalThis.window = globalThis;
    globalThis.location = { href: "http://owned.invalid/" };
    globalThis.options = ${JSON.stringify(options)};
    const scheduleTimeout = setTimeout;
    globalThis.setTimeout = (callback, delay) => {
      if (options.timerThrow) throw new Error("timer scheduling failed");
      return scheduleTimeout(callback, delay);
    };
    globalThis.rafCalls = 0;
    globalThis.sentFrames = 0;
    globalThis.requestAnimationFrame = (callback) => {
      rafCalls++;
      if (rafCalls === options.rafFailAt) throw new Error("frame scheduling failed " + rafCalls);
      return setTimeout(() => callback(performance.now()), 0);
    };
    globalThis.EventTarget = class EventTarget {
      dispatchEvent() { return true; }
    };
    globalThis.Element = class Element {
      constructor(tagName, testId) {
        this.tagName = tagName;
        this.testId = testId;
        this.isConnected = true;
        this.outerHTML = "<" + tagName.toLowerCase() + ">fixture</" + tagName.toLowerCase() + ">";
        this.textContent = "FINAL-MARKER";
      }
      getAttribute(name) { return name === "data-testid" ? this.testId : null; }
      hasAttribute() { return false; }
      getBoundingClientRect() { return { top: 0, left: 0, right: 100, bottom: 50, width: 100, height: 50 }; }
      querySelector() {
        if (options.domFault === "row") throw new Error("row lookup failed");
        return null;
      }
    };
    globalThis.HTMLElement = class HTMLElement extends Element {};
    globalThis.HTMLInputElement = class HTMLInputElement extends HTMLElement {};
    globalThis.HTMLTextAreaElement = class HTMLTextAreaElement extends HTMLElement {
      disabled = false;
      readOnly = false;
      value = "";
      focus() { if (options.focused !== false) document.activeElement = this; }
    };
    const body = new HTMLElement("BODY");
    const input = new HTMLTextAreaElement("TEXTAREA", "message-input");
    input.parentElement = body;
    const assistant = new HTMLElement("DIV", "message-assistant");
    const list = new HTMLElement("DIV", "message-list");
    const send = new HTMLElement("BUTTON", "send-message");
    globalThis.document = {
      input, assistant, activeElement: body,
      addEventListener() {},
      querySelector(selector) {
        if (options.domFault === "terminal" && selector.includes("stop-turn")) throw new Error("terminal lookup failed");
        if (selector.includes("message-input")) return input;
        if (selector.includes("message-list")) return list;
        if (selector.includes("send-message")) return send;
        return null;
      },
      querySelectorAll(selector) {
        if (options.domFault === "rows") throw new Error("assistant lookup failed");
        return selector === '[data-testid="message-assistant"]' ? [assistant] : [];
      },
    };
    globalThis.getComputedStyle = () => ({ display: "block", visibility: "visible", pointerEvents: "auto" });
    globalThis.WebSocket = class WebSocket extends EventTarget {
      static OPEN = 1;
      readyState = 1;
      _id = "owned-socket";
      url = "ws://owned.invalid/rpc?server=test-server&channel=runtime&workspace=test-workspace";
      send() {}
      _apiSendToPage() {
        sentFrames++;
        if (options.apiThrow) throw new Error("application delivery failed");
      }
    };
    globalThis.__phoneRenderInputResult = () => null;
    globalThis.__phoneRenderArmInput = () => {};
  `);

  // Serialize the callback before entering a fresh global scope, as browser evaluation does.
  async function evaluate(callback, argument) {
    const transferred = JSON.stringify(argument) ?? "undefined";
    const result = await execute(`(${callback.toString()})(${transferred})`);
    return result === undefined ? undefined : structuredClone(result);
  }
  const input = {
    async waitFor() {},
    async click() { execute("document.input.focus()"); },
    async fill(value) { execute(`document.input.value = ${JSON.stringify(value)}`); },
    async evaluate(callback) { return structuredClone(await execute(`(${callback.toString()})(document.input)`)); },
    async press() { throw new Error("original key delivery failure"); },
  };
  return {
    execute,
    evaluate,
    getByTestId(id) { assert.equal(id, "message-input"); return input; },
    async waitForFunction(callback, argument) { assert.equal(Boolean(await evaluate(callback, argument)), true); },
  };
}

async function withinDispatchDeadline(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("dispatch remained pending")), 250); }),
    ]);
  } finally { clearTimeout(timer); }
}

for (const [name, factory] of measurementFactories) {
  for (const focused of [false, true]) {
    test(`model-independent ${name}: serialized input failure diagnostics preserve ${focused ? "key delivery error" : "focus state"}`, async (t) => {
      const page = browserRealm(t, { focused });
      assert.equal(await page.evaluate(() => typeof focusState), "undefined");
      const measurements = factory({ performance, waitForTwoFrames: async () => {}, collectLongTasks: async () => [] });
      const [result] = await measurements.measureInputFeedback(page, {}, "test-source", 2, "unmounted", 1);
      assert.equal(result.ok, false);
      assert.equal(result.diagnostic.focusState.focused, focused);
      assert.deepEqual(result.diagnostic.focusState, result.focusState);
      assert.equal(result.diagnostic.inputConnected, true);
      assert.match(result.error, focused ? /original key delivery failure/ : /input focus did not remain/);
      assert.equal(result.diagnostic.activeElementTag, focused ? "TEXTAREA" : "BODY");
    });
  }
}

function installDispatchProbe(page) {
  const { installPerformanceInstrumentation } = createPrivateScrollV1Helpers({});
  page.execute(`(${installPerformanceInstrumentation.toString()})()`);
  page.execute(`
    __phoneRenderInstallMockSocketSendObserver();
    const socket = new WebSocket();
    socket.dispatchEvent({ type: "open" });
    socket.send(JSON.stringify({ id: 1, method: "thread/read", params: { threadId: "test-thread" } }));
  `);
}

const dispatchPayload = {
  server: "test-server", channel: "runtime", workspace: "test-workspace", threadId: "test-thread", threadReadId: 1,
  frame: { method: "turn/completed", params: { sequence: 2 } },
  waitTwoFrames: true, finalMarker: "FINAL-MARKER",
};

for (const [name, options, expectedError] of [
  ["timer scheduler", { timerThrow: true }, "timer scheduling failed"],
  ["application API", { apiThrow: true }, "application delivery failed"],
  ["first frame scheduler", { rafFailAt: 1 }, "frame scheduling failed 1"],
  ["second frame scheduler", { rafFailAt: 2 }, "frame scheduling failed 2"],
  ["assistant DOM after two frames", { domFault: "rows" }, "assistant lookup failed"],
  ["row DOM after two frames", { domFault: "row" }, "row lookup failed"],
  ["terminal DOM after two frames", { domFault: "terminal" }, "terminal lookup failed"],
]) {
  test(`model-independent scroll-v1: timer dispatch rejects ${name} failure instead of hanging`, async (t) => {
    const page = browserRealm(t, options);
    installDispatchProbe(page);
    await assert.rejects(
      withinDispatchDeadline(page.evaluate((payload) => window.__phoneRenderDispatchFrameInTask(payload), dispatchPayload)),
      (error) => error.message === expectedError,
    );
    assert.equal(page.execute("sentFrames"), options.timerThrow ? 0 : 1, "failed delivery is never replayed");
    if (options.domFault) assert.equal(page.execute("rafCalls"), 2, "DOM failure occurs after the awaited frames");
  });
}

test("model-independent scroll-v1: successful timer dispatch settles once after two frames", async (t) => {
  const page = browserRealm(t);
  installDispatchProbe(page);
  const result = await withinDispatchDeadline(page.evaluate((payload) => window.__phoneRenderDispatchFrameInTask(payload), dispatchPayload));
  assert.equal(result.delivered, true);
  assert.equal(result.finalAssistantRow.finalMarkerPresent, true);
  assert.equal(result.finalAssistantRow.runtimeTerminalUi, true);
  assert.equal(page.execute("rafCalls"), 2);
  assert.equal(page.execute("sentFrames"), 1);
  const missing = await page.evaluate((payload) => window.__phoneRenderDispatchFrameInTask(payload), { ...dispatchPayload, threadReadId: 99 });
  assert.equal(missing.delivered, false);
  assert.equal(page.execute("sentFrames"), 1);
});

function installStreamTelemetryFixture(page) {
  // These controlled transport timestamps intentionally precede marker visibility.
  page.execute(`
    globalThis.streamIndex = 0;
    globalThis.__phoneRenderDispatchFrameInTask = (payload) => ({ delivered: true, browserMockId: "owned-socket", dispatchHandlerSyncMs: 1 });
    globalThis.__phoneRenderArmMutation = () => ({ observedRoot: true });
    globalThis.__phoneRenderDispatchActiveStreamInTasks = (payload) => {
      streamIndex++;
      const completion = streamIndex * 200;
      document.assistant.textContent = payload.finalMarker;
      return {
        delivered: payload.frames.length, browserMockId: "owned-socket",
        firstDeltaDispatchAt: completion - 10, completionDispatchAt: completion, deltaBurstDispatchMs: 10,
        frameResults: payload.frames.map((frame) => ({ method: frame.method, sequence: frame.params.sequence,
          serverId: frame.params.serverId, threadId: frame.params.threadId, turnId: frame.params.turnId,
          browserMockId: "owned-socket", dispatchHandlerSyncMs: 1 })),
        taskResults: [{ frameMethods: ["item/delta"], wallMs: 1 }, { frameMethods: ["item/delta", "turn/completed"], wallMs: 2 }],
      };
    };
    globalThis.__phoneRenderMutationResult = () => ({ finishedAt: streamIndex * 200 + 10,
      notificationDispatchToTwoFrameOpportunityMs: 20, agentRevision: { fixtureMarkerPresent: true } });
    globalThis.__phoneRenderLongTasksBetween = () => [];
    globalThis.__phoneRenderLongAnimationFrameSupport = () => false;
  `);
}

for (const [name, factory] of measurementFactories) {
  test(`model-independent ${name}: aggregate final flush uses final-marker visibility across two streams`, async (t) => {
    const page = browserRealm(t);
    installStreamTelemetryFixture(page);
    let followedStreams = 0;
    const measurements = factory({
      assert, performance, activeDeltaChunksPerStream: 2, serverId: "test-server", threadId: "test-thread",
      async scrollTranscriptToLatest(_page, _marker, options) {
        if (!options?.requireMarkerVisible) return {};
        followedStreams++;
        return {
          before: { sampledAtPageTimeMs: followedStreams * 200 + 12, targetMarkerVisibleWithinMessageList: false },
          after: { targetVisibleWithinMessageList: true, targetMarkerVisibleWithinMessageList: true },
          afterPageTimeMs: followedStreams * 200 + (followedStreams === 1 ? 90 : 150), afterTwoFrames: true,
          action: "controlled-visibility-fixture", pollCount: 3, stableSamples: 2,
        };
      },
    });
    const state = { nextSequence: 1, workspacePath: "test-workspace", activeThreadReadRequestId: 1 };
    const result = await measurements.measureActiveMarkdownDelta(page, state, "source", 2, "unmounted", 2, false);
    const flushes = result.observations.filter((entry) => entry.scenario === "active-markdown-final-flush");
    assert.deepEqual(flushes.map((entry) => entry.durationMs), [90, 150]);
    assert.deepEqual(result.evidence.bursts.map((entry) => entry.completionToFinalMarkerVisibleTwoFramesMs), [90, 150]);
    assert.deepEqual(result.evidence.bursts.map((entry) => entry.completionToTwoFrameOpportunityMs), [10, 10]);
    assert.ok(flushes.every((entry) => entry.ok));
    assert.equal(result.evidence.dispatchOrderValid, true);
    assert.equal(result.evidence.finalFlushDurationMs, 150);
    assert.equal(state.activeStreamEvidence.finalFlushDurationMs, flushes.at(-1).durationMs);
  });
}

test("model-independent baseline-r2: pinned source counts reject missing, invalid and mismatched ledger entries", async (t) => {
  const context = await RunContext.create(import.meta.url, { tier: "unit", modelPolicy: "model-independent", retainSuccessLogs: true });
  let failure;
  const cases = [];
  try {
    const fixtureRoot = context.pathInState("source-input-fixture");
    const evidenceRoot = resolve(fixtureRoot, "target/private-phone-ux-implementation");
    const bundleRoot = resolve(evidenceRoot, "bundle");
    await mkdir(bundleRoot, { recursive: true });
    const bundleFiles = [];
    for (let index = 0; index < 37; index++) {
      const path = index === 0 ? "index.html" : `fixture-${index}.txt`;
      const bytes = Buffer.from(`model-independent fixture ${index}`);
      await writeFile(resolve(bundleRoot, path), bytes);
      bundleFiles.push({ path, size: bytes.length, sha256: sha256(bytes) });
    }
    const sourceTreeSha256 = "a".repeat(64);
    const sharedDigest = "b".repeat(64);
    const freezeDigest = "c".repeat(64);
    const dependencyDigest = "d".repeat(64);
    const manifest = {
      status: "complete", sourceTreeSha256, sourceUnchanged: true, snapshotUnchangedDuringExport: true,
      inputRoots: [{ name: "mobile", sha256: "e".repeat(64), fileCount: 1 }, { name: "studio-shared", sha256: sharedDigest, fileCount: 1 }],
      dependencyProvenance: { sourceTreeSha256Before: dependencyDigest, sourceTreeSha256After: dependencyDigest, sourceUnchanged: true },
      bundleFiles, bundleFileCount: 37, bundleSha256: sha256(Buffer.from(JSON.stringify(bundleFiles))), indexHtmlSha256: bundleFiles[0].sha256,
    };
    const manifestPath = resolve(evidenceRoot, "manifest.json");
    const provenancePath = resolve(evidenceRoot, "provenance.json");
    const manifestBytes = Buffer.from(JSON.stringify(manifest));
    await writeFile(manifestPath, manifestBytes);
    async function readSpec(frozenCount, manifestCount) {
      const provenance = {
        frozenSourceManifestSha256: freezeDigest, frozenSourceEntryCount: frozenCount,
        sourceTreeSha256, dependencySourceTreeSha256: dependencyDigest,
        sourceCompleteness: { manifestFileCount: manifestCount, workspaceComplementCopied: false },
        complementarySourceDescription: "controlled count-ledger fixture",
        sourceComplementStableDuringCopy: null, bundleSha256: manifest.bundleSha256,
        bundleManifest: manifestPath, bundleRoot,
      };
      const provenanceBytes = Buffer.from(JSON.stringify(provenance));
      await writeFile(provenancePath, provenanceBytes);
      const options = {
        "--before-manifest": manifestPath, "--before-source-provenance": provenancePath, "--before-bundle-root": bundleRoot,
        "--before-export-manifest-sha256": sha256(manifestBytes), "--before-source-provenance-sha256": sha256(provenanceBytes),
        "--before-source-tree-sha256": sourceTreeSha256, "--before-shared-input-sha256": sharedDigest,
        "--before-source-freeze-digest": freezeDigest, "--before-dependency-source-tree-sha256": dependencyDigest,
      };
      return createPrivateBaselineR2SourceInputs({
        assert, assertPathWithinApprovedRoots, basename, dirname, lstat, readFile, relative, resolve, sep, sha256,
        repoRoot: fixtureRoot, coreAttributionOnly: false, verifyMobileExportManifestEnvelope,
        optionValue: (name, fallback) => options[name] ?? fallback,
        requiredOption: (name) => { assert.ok(options[name]); return options[name]; },
        requiredDigest: (name) => { assert.match(options[name], /^[a-f0-9]{64}$/); return options[name]; },
        resolveProvenanceReference: (reference, base) => resolve(base, reference),
      }).readSourceSpec("before");
    }
    assert.equal((await readSpec(2, 2)).frozenSourceEntryCount, 2);
    assert.equal((await readSpec(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)).frozenSourceEntryCount, Number.MAX_SAFE_INTEGER);
    await assert.rejects(readSpec(undefined, undefined), /frozen source entry count must be a positive integer/);
    cases.push("both counts absent rejected");
    for (const value of [undefined, null, 0, -1, 1.5, "2", false, {}, [], Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(readSpec(value, 2), /frozen source entry count must be a positive integer/);
      await assert.rejects(readSpec(2, value), /source completeness must report a positive manifest file count/);
      cases.push(`each invalid count rejected: ${JSON.stringify(value) ?? "absent"}`);
    }
    await assert.rejects(readSpec(2, 3), /freeze entry count consistent with its completeness ledger/);
    cases.push("positive mismatched counts rejected");
    await context.writeArtifactJson("count-ledger-cases.json", { cases, boundary: "real fixture files; no builder, browser renderer or model invoked" });
  } catch (error) { failure = error; throw error; }
  finally {
    await context.finish(failure ? "failed" : "passed", { cases }, failure);
    t.diagnostic(`RunContext: ${context.runRoot}`);
  }
});
