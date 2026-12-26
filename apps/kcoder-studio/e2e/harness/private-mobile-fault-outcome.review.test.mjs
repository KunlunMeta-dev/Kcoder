import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { createPrivateMobileFaultCaseRunner } from "./private-mobile-fault-outcome.mjs";
import { createPrivateRelativeRefreshFaults } from "./private-mobile-refresh-relative-faults.mjs";
import { createPrivateMatrixRefreshFaults } from "./private-mobile-refresh-matrix-faults.mjs";
import { createPrivateMinuteBoundaryFaultScenarios } from "./private-mobile-minute-boundary-fault-scenarios.mjs";
import { createPrivateHomeSamplesR2Scenarios } from "./private-candidate-modules/home-samples-r2/scenarios.mjs";
import { createPrivateHomeSamplesR2Network } from "./private-candidate-modules/home-samples-r2/network.mjs";

// Deterministic dependency faults validate harness reporting, never model or native UI behavior.
const refreshScenarioId = "refresh-send-background-return-n30";
const round = value => Math.round(value * 1000) / 1000;
const sha256 = value => createHash("sha256").update(value).digest("hex");
const variants = [
  ["relative", createPrivateRelativeRefreshFaults],
  ["matrix", createPrivateMatrixRefreshFaults],
  ["minute-boundary", createPrivateMinuteBoundaryFaultScenarios],
  ["home-samples-r2", createPrivateHomeSamplesR2Scenarios],
];

function runnerFixture(overrides = {}) {
  const rows = [], requiredScenarioFailures = [], progress = [];
  let closeCount = 0;
  const runCase = createPrivateMobileFaultCaseRunner({
    refreshScenarioId, network: {}, context: { redactText: value => value },
    rows, requiredScenarioFailures, performance, round,
    newMobilePage: async () => ({ isClosed: () => false }), connectMobile: async () => {},
    waitForGatewayRpcQuiescence: async () => ({ status: "DRAINED" }),
    summarizeNetwork: () => ({}), describeVisiblePage: async () => ({}),
    closeOwnedMobilePage: async () => { closeCount++; },
    persistProgress: async () => { progress.push(structuredClone(rows)); },
    ...overrides,
  });
  return { runCase, rows, requiredScenarioFailures, progress, closeCount: () => closeCount };
}

test("formal refresh requires explicit complete coverage; ordinary asserted faults can pass without sample coverage", async () => {
  const fixture = runnerFixture();
  for (const [coverage, expected] of [["PASS", "PASS"], ["PARTIAL", "PARTIAL"], ["NOT_RUN", "NOT_RUN"],
    ["FAIL", "FAIL"], [undefined, "PARTIAL"], ["SMOKE", "PARTIAL"], ["DIAGNOSTIC_ONLY", "PARTIAL"]]) {
    const failuresBefore = fixture.requiredScenarioFailures.length;
    const row = await fixture.runCase(refreshScenarioId, {}, async (_page, result) => {
      if (coverage !== undefined) result.checks.coverageStatus = coverage;
    });
    assert.equal(row.status, expected);
    assert.equal(fixture.requiredScenarioFailures.length - failuresBefore, expected === "PASS" ? 0 : 1);
    assert.equal(row.pageCleanup.status, "CLOSED");
  }
  const ordinary = await fixture.runCase("ordinary-asserted-fault", {}, async () => {});
  assert.equal(ordinary.status, "PASS");
  assert.equal(fixture.progress.length, 8);
  assert.equal(fixture.closeCount(), 8);
});

for (const [mode, status] of [["refreshSmokeMode", "SMOKE"], ["refreshDiagnosticMode", "DIAGNOSTIC_ONLY"]]) {
  test(`${mode} has an independent outcome and never upgrades missing or formal evidence`, async () => {
    const fixture = runnerFixture({ [mode]: true });
    for (const coverage of [status, "PASS", "PARTIAL", "NOT_RUN", "FAIL", undefined]) {
      const row = await fixture.runCase(refreshScenarioId, {}, async (_page, result) => { result.checks.coverageStatus = coverage; });
      assert.equal(row.status, coverage === status ? status : ["PARTIAL", "NOT_RUN", "FAIL"].includes(coverage) ? coverage : "PARTIAL");
    }
    assert.equal(fixture.requiredScenarioFailures.length, 5);
  });
}

test("mandatory refresh consumes real network coverage for failed, unknown and missing HTTP terminals", async () => {
  const actual = createPrivateHomeSamplesR2Network({ round, distribution: () => ({}), percentile: () => null });
  for (const outcome of ["FORWARDED", "FAILED", "UNKNOWN", "MISSING", "NO_REQUEST"]) {
    const network = actual.createNetworkLedger();
    // A failed peer scenario must not contaminate an independently complete refresh.
    network.httpRouteRequests.push({ routeRequestOrdinal: 1, scenario: "peer" });
    network.httpRouteTerminals.push({ routeRequestOrdinal: 1, outcome: "FAILED", forwardingOutcome: "NOT_FORWARDED" });
    if (outcome !== "NO_REQUEST") network.httpRouteRequests.push({ routeRequestOrdinal: 2, scenario: refreshScenarioId });
    if (!["MISSING", "NO_REQUEST"].includes(outcome)) {
      network.httpRouteTerminals.push({ routeRequestOrdinal: 2, outcome: outcome === "UNKNOWN" ? "FAILED" : outcome,
        forwardingOutcome: outcome === "UNKNOWN" ? "UNKNOWN" : outcome, abortStatus: "SUCCEEDED" });
    }
    if (outcome === "FORWARDED") network.httpResponsePathDelays.push({ routeRequestOrdinal: 2 });
    const fixture = runnerFixture({ network, summarizeNetwork: actual.summarizeNetwork });
    const row = await fixture.runCase(refreshScenarioId, {}, async (_page, result) => { result.checks.coverageStatus = "PASS"; });
    assert.equal(row.status, outcome === "FORWARDED" ? "PASS" : "PARTIAL");
    assert.equal(row.checks.httpRouteCoverage.requestCount, outcome === "NO_REQUEST" ? 0 : 1);
    assert.equal(row.checks.httpRouteCoverage.unknownForwardingCount, outcome === "UNKNOWN" ? 1 : 0);
  }
});

test("primary failures survive page diagnostics, page cleanup and recovery drain failures, then the next case runs", async () => {
  let closes = 0;
  const fixture = runnerFixture({
    describeVisiblePage: async () => { throw new Error("secondary page diagnostic failed"); },
    closeOwnedMobilePage: async () => { closes++; if (closes === 1) throw new Error("owned page close failed"); },
    waitForGatewayRpcQuiescence: async (_network, timeout) => {
      if (timeout === 2000) throw new Error("recovery drain unavailable");
      return { status: "DRAINED" };
    },
  });
  const failed = await fixture.runCase("primary-fault", {}, async () => { throw new Error("original assertion failed"); });
  assert.equal(failed.error, "original assertion failed");
  assert.equal(failed.diagnosticErrors[0].error, "secondary page diagnostic failed");
  assert.equal(failed.pageCleanup.error, "owned page close failed");
  assert.equal(failed.recoveryDrainError, "recovery drain unavailable");
  assert.deepEqual(fixture.requiredScenarioFailures, [{ scenario: "primary-fault", reason: "original assertion failed" }]);
  assert.equal((await fixture.runCase("following-case", {}, async () => {})).status, "PASS");
  assert.equal(fixture.rows.length, 2);
  assert.equal(fixture.progress.length, 2);
});

test("an owned page cleanup failure prevents a successful assertion from becoming PASS", async () => {
  const fixture = runnerFixture({ closeOwnedMobilePage: async () => { throw new Error("owned close unavailable"); } });
  const row = await fixture.runCase("asserted-case", {}, async () => {});
  assert.equal(row.status, "FAIL");
  assert.equal(row.error, "owned close unavailable");
  assert.equal(row.pageCleanup.status, "FAIL");
  assert.deepEqual(fixture.requiredScenarioFailures, [{ scenario: "asserted-case", reason: "owned close unavailable" }]);
  assert.equal(fixture.progress.length, 1);
});

test("a crashed page status probe cannot replace the primary failure or skip owned cleanup", async () => {
  const fixture = runnerFixture({ newMobilePage: async () => ({ isClosed() { throw new Error("page status unavailable"); } }) });
  const row = await fixture.runCase("crashed-page", {}, async () => { throw new Error("original page failure"); });
  assert.equal(row.error, "original page failure");
  assert.equal(row.diagnosticErrors[0].stage, "page-status");
  assert.equal(row.pageCleanup.status, "CLOSED");
  assert.equal(fixture.closeCount(), 1);
});

function suiteFixture({ selectedFaultScenario, failConnection = false, failDiagnostics = false } = {}) {
  const artifacts = [];
  let closed = 0;
  const network = { httpRouteRequests: [], httpResponsePathDelays: [], websocketResponsePathDelays: [], rpcEvents: [] };
  const page = {
    isClosed: () => false,
    goto: async () => {
      if (failConnection) throw new Error("original owned connection failure");
      return { status: () => 200 };
    },
  };
  const locator = { waitFor: async () => {}, fill: async () => {}, click: async () => {} };
  page.locator = page.getByTestId = () => locator;
  const context = { redactText: value => value, writeArtifactJson: async (name, value) => { artifacts.push([name, structuredClone(value)]); } };
  const dependencies = {
    assert, performance, round, sha256, refreshScenarioId, selectedFaultScenario,
    faultScenarioIds: Array(10).fill("scenario"), sampleCount: 30, DEFAULT_SAMPLES: 30,
    delayValues: [0, 300, 600, 1000], DEFAULT_DELAYS: [0, 300, 600, 1000],
    newMobilePage: async () => page,
    connectMobile: async () => { if (failConnection) throw new Error("original owned connection failure"); },
    ensureFixtureSessionVisible: async () => {},
    waitForGatewayRpcQuiescence: async () => ({ status: "DRAINED" }),
    closeOwnedMobilePage: async () => { closed++; },
    describeVisiblePage: async () => { if (failDiagnostics) throw new Error("secondary describe failure"); return {}; },
    capturePrivateFailureScreenshot: async () => { if (failDiagnostics) throw new Error("secondary screenshot failure"); return {}; },
    createAcceptedTurnReceiptFixture: () => ({ summary: () => ({}) }),
    createResponseJitter: () => ({}), summarizeNetwork: () => ({}),
    observeLoginResponses: () => () => {}, summarizeHttpDelaySample: value => value,
  };
  return { dependencies, network, page, context, artifacts, closed: () => closed };
}

for (const [name, factory] of variants) {
  test(`${name} actual exported factory retains primary failures and records every following scenario`, async () => {
    const fixture = suiteFixture({ failConnection: true, failDiagnostics: true });
    const actual = factory(fixture.dependencies);
    const result = await actual.runPhoneUxFaultScenarios({}, { baseUrl: "http://owned.invalid" }, fixture.network, { turnStart: 0 }, [], fixture.context, null);
    assert.equal(result.rows.length, 10);
    assert.equal(result.requiredScenarioFailures.length, 10);
    for (const row of result.rows) {
      assert.equal(row.status, "FAIL");
      assert.equal(row.error, "original owned connection failure");
    }
    assert.equal(result.rows[0].diagnosticErrors[0].error, "secondary describe failure");
    assert.equal(result.rows[0].pageCleanup.status, "CLOSED");
    const jitter = fixture.artifacts.find(([file]) => file === "phone-ux-jitter-pairing-setup.json")[1];
    assert.equal(jitter.error, "original owned connection failure");
    assert.deepEqual(jitter.diagnosticErrors.map(item => item.stage), ["describe-page", "screenshot"]);
    assert.ok(fixture.closed() >= 10);
    assert.equal(fixture.artifacts.at(-1)[1].completedScenarioCount, 10);
    assert.equal(fixture.artifacts.at(-1)[1].status, "PARTIAL_FAIL");
  });

  test(`${name} actual exported factory preserves PASS for a completed ordinary assertion scenario`, async () => {
    const fixture = suiteFixture({ selectedFaultScenario: "slow-status-12s" });
    fixture.network.httpRouteRequests.push({ scenario: "slow-status-12s", apiPath: "/api/servers/status", startedAtEpochMs: 1 });
    fixture.dependencies.waitFor = async probe => {
      const value = await probe();
      assert.ok(value, "the controlled fixture must satisfy the actual scenario request probe");
      return value;
    };
    fixture.dependencies.openFixtureSession = async () => {};
    fixture.dependencies.waitForGatewayRpcQuiescence = async () => {
      fixture.network.httpResponsePathDelays.push({ scenario: "slow-status-12s", apiPath: "/api/servers/status", configuredDelayMs: 12000, appliedDelayMs: 12000 });
      return { status: "DRAINED" };
    };
    fixture.dependencies.assertApplicationDelay = (sample, expected) => { assert.equal(sample.configuredDelayMs, expected); };
    // Local connection helpers also exercise login controls on the relative/matrix factories.
    const controls = { waitFor: async () => {}, fill: async () => {}, click: async () => {}, first: () => ({ waitFor: async () => {} }) };
    fixture.page.getByTestId = fixture.page.locator = () => controls;
    const result = await factory(fixture.dependencies).runPhoneUxFaultScenarios({}, { baseUrl: "http://owned.invalid" }, fixture.network, { turnStart: 0 }, [], fixture.context, null);
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].status, "PASS");
    assert.equal(result.rows[0].checks.historyVisibleBeforeSlowStatusResponse, true);
    assert.deepEqual(result.requiredScenarioFailures, []);
  });
}

test("relative and matrix factories validate one-minute, hour, day and capture-boundary labels against the actual zh-CN locale", async () => {
  // Execute the real locale and its imports; keep this loader scoped to this one import.
  const localeRoot = new URL("../../mobile/src/i18n/", import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      return nextResolve(context.parentURL?.startsWith(localeRoot) && specifier.startsWith(".") && !/\.(?:[cm]?js|tsx?|json)$/.test(specifier) ? `${specifier}.ts` : specifier, context);
    },
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      return url.startsWith(localeRoot) && url.endsWith(".ts")
        ? { ...loaded, format: "module", source: stripTypeScriptTypes(String(loaded.source)) } : loaded;
    },
  });
  let zhCN;
  try { ({ zhCN } = await import(new URL("locales/zh-CN.ts", localeRoot))); }
  finally { hooks.deregister(); }
  for (const [name, factory] of variants.slice(0, 2)) {
    const actual = factory({ assert, HOME_RELATIVE_TIME_CAPTURE_TOLERANCE_MS: 0 });
    for (const [seconds, key, count] of [[1, "home.just_now"], [60, "home.minutes_ago", 1], [120, "home.minutes_ago", 2],
      [3600, "home.hours_ago", 1], [86400, "home.days_ago", 1]]) {
      const expected = zhCN[key].replace("{p0}", String(count));
      assert.equal(actual.homeRelativeTimeLabelForAgeSeconds(seconds), expected, name);
      const fixtureTime = 1_000_000, now = fixtureTime + seconds * 1000;
      const presentation = { fixture: { updatedAt: fixtureTime }, captureStartedAtBrowserEpochMs: now,
        captureFinishedAtBrowserEpochMs: now, capturedAtNodeEpochMs: now, relativeTimeText: expected };
      assert.equal(actual.assertHomeRelativeTimeMatchesFixture(presentation, "locale regression").observedRelativeTimeLabel, expected);
      if (count) assert.throws(() => actual.assertHomeRelativeTimeMatchesFixture({ ...presentation, relativeTimeText: expected.replace(/前$/, "") }, "missing suffix"));
    }
    const timestamp = 1_000_000;
    const boundary = { fixture: { updatedAt: timestamp }, captureStartedAtBrowserEpochMs: timestamp + 119_000,
      captureFinishedAtBrowserEpochMs: timestamp + 120_000, capturedAtNodeEpochMs: timestamp + 120_000 };
    for (const count of [1, 2]) assert.doesNotThrow(() => actual.assertHomeRelativeTimeMatchesFixture({
      ...boundary, relativeTimeText: zhCN["home.minutes_ago"].replace("{p0}", String(count)),
    }, "minute capture boundary"));
  }
});
