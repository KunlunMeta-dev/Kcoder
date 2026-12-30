import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  archiveMobileWebExport,
  inspectMobileWebExportSourceIdentity,
  restoreMobileWebExportArchive,
} from "../../e2e/harness/mobile-web-export-archive.mjs";
import { startChromium } from "../../e2e/harness/chromium.mjs";
import { startGateway } from "../../e2e/harness/gateway.mjs";
import { exportMobileWeb } from "../../e2e/harness/mobile-web-export.mjs";
import { repoRoot, runIntegration, waitFor } from "../../e2e/harness/run-context.mjs";
import { materializeWorkspace } from "../../e2e/harness/workspace-fixture.mjs";

const PREFERENCES_KEY = "kcoder-studio:mobile-app-preferences:v1";
const QUESTION_IDS = {
  terminal: "retirement-terminal",
  pending: "retirement-pending",
  failed: "retirement-failed",
  unknown: "retirement-unknown",
};
const suiteSourceAtLoad = await readFile(new URL(import.meta.url));

// Real Mobile Web TaskScreen and TaskRuntime with a page-owned RPC fixture.
// The fixture supplies only the async-question protocol; no model is called.
await runIntegration(import.meta.url, {
  testId: "mobile-async-question-terminal-projection-and-read-retry",
  tier: "full-integration",
  modelPolicy: "model-independent real Mobile Web/Gateway/TaskScreen with page-scoped async-question protocol fixture; no paid model calls",
  retainSuccessEvidence: true,
  evidenceReason: "Terminal async-question projection, draft ownership, and list-read retry need real TaskScreen evidence",
}, async context => {
  const { path: workspace } = await materializeWorkspace(context, "minimal");
  const mobileRoot = resolve(process.env.KCODER_E2E_MOBILE_SOURCE_ROOT || resolve(repoRoot, "apps/kcoder-studio/mobile"));
  const sourceRoots = [
    { name: "mobile", path: mobileRoot, destination: "apps/kcoder-studio/mobile" },
    { name: "studio-shared", path: resolve(mobileRoot, "../shared"), destination: "apps/kcoder-studio/shared" },
  ];
  const dependencyRoot = process.env.KCODER_E2E_MOBILE_DEPENDENCY_ROOT || undefined;
  const sourceManifestPath = process.env.KCODER_E2E_MOBILE_SOURCE_MANIFEST;
  const sourceManifestSha256 = process.env.KCODER_E2E_MOBILE_SOURCE_MANIFEST_SHA256;
  assert.equal(Boolean(sourceManifestPath), Boolean(sourceManifestSha256),
    "frozen source manifest evidence requires both KCODER_E2E_MOBILE_SOURCE_MANIFEST and its SHA-256 pin");
  let sourceManifestEvidence = null;
  if (sourceManifestPath) {
    const resolvedManifestPath = resolve(sourceManifestPath);
    const manifestBytes = await readFile(resolvedManifestPath);
    const actualManifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
    assert.equal(actualManifestSha256, sourceManifestSha256, "frozen Mobile source manifest differs from the caller pin");
    const manifest = JSON.parse(manifestBytes.toString("utf8"));
    assert.equal(manifest.frozenCheckout, resolve(mobileRoot, "../.."),
      "frozen source manifest checkout differs from the selected Mobile source root");
    assert.equal(manifest.dependencyRoot, dependencyRoot ? resolve(dependencyRoot) : resolve(mobileRoot, "node_modules"),
      "frozen source manifest dependency root differs from the selected dependency root");
    assert.deepEqual(manifest.preparationChanges, [], "frozen source preparation must not include source changes");
    assert.match(manifest.typecheck ?? "", /^passed\b/, "frozen Mobile source typecheck must have passed");
    assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0, "frozen source manifest must include its bounded file table");
    sourceManifestEvidence = {
      path: resolvedManifestPath,
      sha256: actualManifestSha256,
      frozenCheckout: manifest.frozenCheckout,
      fileCount: manifest.files.length,
      baseCommit: manifest.baseCommit,
      typecheck: manifest.typecheck,
    };
  }
  const sourceIdentity = await inspectMobileWebExportSourceIdentity({ sourceRoots });
  const archivePath = process.env.KCODER_E2E_MOBILE_WEB_EXPORT_ARCHIVE;
  const archiveSha256 = process.env.KCODER_E2E_MOBILE_WEB_EXPORT_ARCHIVE_SHA256;
  assert.equal(Boolean(archivePath), Boolean(archiveSha256),
    "Mobile Web archive reuse requires both KCODER_E2E_MOBILE_WEB_EXPORT_ARCHIVE and its SHA-256 pin");
  const mobileWeb = archivePath
    ? await restoreMobileWebExportArchive(context, {
        archivePath,
        expectedArchiveSha256: archiveSha256,
        sourceIdentity,
        outputName: "async-question-retirement-mobile-web-archive-restored",
      })
    : await exportMobileWeb(context, {
        label: "async-question-retirement-mobile-web-export",
        outputName: "async-question-retirement-mobile-web",
        mobileRoot,
        sourceRoots,
        dependencyRoot,
        timeoutMs: 10 * 60 * 1000,
        overallTimeoutMs: 60 * 60 * 1000,
      });
  let archiveEvidence = null;
  if (!archivePath) {
    assert.equal(mobileWeb.sourceTreeSha256, sourceIdentity.sourceTreeSha256,
      "completed Mobile Web export must match the source identity pinned before export");
    const archive = await archiveMobileWebExport(context, { exportResult: mobileWeb, sourceIdentity });
    archiveEvidence = {
      mode: "fresh-export-sealed-as-verified-data-only-archive",
      path: archive.path,
      sha256: archive.sha256,
      size: archive.size,
      bundleSha256: archive.bundleSha256,
      resourceCount: archive.resourceCount,
      totalResourceBytes: archive.totalResourceBytes,
      sourceTreeSha256: sourceIdentity.sourceTreeSha256,
      originalManifestSha256: archive.originalManifestSha256,
      dependencyProvenanceIsHistorical: archive.dependencyProvenanceIsHistorical,
    };
    mobileWeb.archivePath = archive.path;
    mobileWeb.archiveSha256 = archive.sha256;
    await context.writeArtifactJson("mobile-web-export-archive-evidence.json", archiveEvidence);
  } else {
    archiveEvidence = {
      mode: "restored-verified-data-only-archive",
      path: mobileWeb.archivePath,
      sha256: mobileWeb.archiveSha256,
      bundleSha256: mobileWeb.bundleSha256,
      resourceCount: mobileWeb.bundleFileCount,
      sourceTreeSha256: mobileWeb.sourceTreeSha256,
    };
    await context.writeArtifactJson("mobile-web-export-archive-evidence.json", archiveEvidence);
  }
  const gateway = await startGateway(context, {
    auth: true,
    label: "async-question-retirement-gateway",
    workspace,
    env: {
      KCODER_STUDIO_MOCK: "1",
      KCODER_STUDIO_WEB_ROOT: mobileWeb.path,
      KCODER_NATIVE_CONNECTIVITY_BINDING_V1: "unavailable-for-ui-protocol-fixture",
    },
  });
  const chromium = await startChromium(context, {
    label: "async-question-retirement-chromium",
    startTimeoutMs: 60_000,
  });
  const page = await chromium.newPage({
    viewport: { width: 390, height: 844 },
    locale: "zh-CN",
  });
  const fixture = createAsyncQuestionFixture();
  await page.addInitScript(({ key }) => {
    if (!localStorage.getItem(key)) {
      localStorage.setItem(key, JSON.stringify({ language: "zh-CN", theme: "system", interfaceVersion: "modern" }));
    }
  }, { key: PREFERENCES_KEY });
  await fixture.install(page);

  const browserErrors = [];
  page.on("pageerror", error => browserErrors.push(`pageerror: ${error.message}`));
  page.on("console", message => {
    if (message.type() === "error") browserErrors.push(`console: ${message.text()}`);
  });

  const screenshots = [];
  try {
    const hosted = await page.goto(gateway.baseUrl, { waitUntil: "domcontentloaded" });
    assert.equal(hosted?.status(), 200, "the isolated Gateway must serve the owned Mobile Web root bundle");
    await page.locator('input[name="token"]').fill(gateway.authToken);
    await Promise.all([
      page.getByTestId("welcome-direct-connection").waitFor({ state: "visible", timeout: 30_000 }),
      page.locator('button[type="submit"]').click(),
    ]);
    await setView(page, 390, "light");
    await page.getByTestId("welcome-direct-connection").click();
    await page.getByTestId("gateway-endpoint").fill(gateway.baseUrl);
    await page.getByTestId("gateway-token").fill(gateway.authToken);
    await page.getByTestId("gateway-connect").click();
    await page.getByTestId("home-interface-modern").waitFor({ state: "visible", timeout: 30_000 });
    await page.getByTestId("new-workspace").waitFor({ state: "visible", timeout: 30_000 });

    await page.getByTestId("new-workspace").click();
    await page.getByTestId("new-task-draft").waitFor({ state: "visible", timeout: 30_000 });
    await waitFor(() => page.getByTestId("message-input").isEnabled(),
      30_000, "NewTaskDraft workspace, models, and runtime readiness", 50, context.abortSignal);
    await page.getByTestId("message-input").fill("ASYNC_QUESTION_RETIREMENT_FIXTURE");
    await page.getByTestId("send-message").click();
    await page.getByTestId("message-input-root").waitFor({ state: "visible", timeout: 30_000 });
    await page.getByTestId("task-header").waitFor({ state: "visible", timeout: 30_000 });
    await waitFor(() => fixture.state.threadStartAcks.find(ack => ack.threadId),
      30_000, "NewTaskDraft thread/start acknowledgement", 50, context.abortSignal);
    await waitFor(() => fixture.state.notificationSockets.size > 0,
      10_000, "owner-bound TaskRuntime notification socket", 50, context.abortSignal);
    fixture.sendChanged(QUESTION_IDS.pending, "pending", 1);
    await waitFor(() => fixture.state.listRequests.find(request => request.threadId),
      30_000, "TaskRuntime async-question list read after a real protocol notification", 50, context.abortSignal);

    const terminalCard = page.getByTestId(`async-question-card-${QUESTION_IDS.terminal}`);
    const pendingCard = page.getByTestId(`async-question-card-${QUESTION_IDS.pending}`);
    const failedCard = page.getByTestId(`async-question-card-${QUESTION_IDS.failed}`);
    const unknownCard = page.getByTestId(`async-question-card-${QUESTION_IDS.unknown}`);
    await Promise.all([
      pendingCard.waitFor({ state: "visible", timeout: 20_000 }),
      failedCard.waitFor({ state: "visible", timeout: 20_000 }),
      unknownCard.waitFor({ state: "visible", timeout: 20_000 }),
    ]);
    assert.equal(await terminalCard.count(), 0, "already-settled history must not render in the active TaskAgent projection");
    assert.ok(fixture.state.listRequests.every(request => request.includeTerminal === true),
      "TaskRuntime must request the complete terminal-inclusive ledger");
    const threadStartAck = fixture.state.threadStartAcks[0];
    assert.equal(fixture.state.threadStartRequests.length, 1,
      "the real NewTaskDraft flow must issue exactly one thread/start request");
    assert.equal(fixture.state.threadStartAcks.length, 1,
      "the fixture owner must come from exactly one successful thread/start acknowledgement");
    assert.ok(threadStartAck.threadId, "thread/start acknowledgement must return the authoritative thread ID");
    assert.equal(threadStartAck.requestId, fixture.state.threadStartRequests[0].requestId,
      "thread/start acknowledgement must match the request sent by the production TaskRuntime");
    assert.equal(threadStartAck.cwd, fixture.state.threadStartRequests[0].cwd,
      "thread/start acknowledgement must retain the original NewTaskDraft workspace");
    assert.equal(threadStartAck.cwd, workspace,
      "the real NewTaskDraft creation request must use the RunContext-owned workspace");
    assert.equal(fixture.state.threadId, threadStartAck.threadId,
      "fixture records must be initialized from the acknowledged TaskRuntime thread ID");
    assert.ok(fixture.state.listRequests.every(request => request.threadId === threadStartAck.threadId),
      "all fixture reads must be bound to the acknowledged TaskRuntime thread");
    assert.deepEqual(fixture.state.ownerMismatches, [],
      "the fixture must never serve question records to an unowned or mismatched thread");
    await capture(page, context, screenshots, "initial-pending-failed-unknown-390-light-zh.png");

    const readsBeforeLocaleReload = fixture.state.listRequests.length;
    const resumesBeforeLocaleReload = fixture.state.threadResumeAcks.length;
    const threadReadsBeforeLocaleReload = fixture.state.threadReadResponses.length;
    await page.evaluate(key => {
      const current = JSON.parse(localStorage.getItem(key) || "{}");
      localStorage.setItem(key, JSON.stringify({ ...current, language: "en" }));
    }, PREFERENCES_KEY);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("message-input-root").waitFor({ state: "visible", timeout: 30_000 });
    await page.getByTestId("task-header").waitFor({ state: "visible", timeout: 30_000 });
    await waitFor(() => fixture.state.listRequests.length > readsBeforeLocaleReload,
      30_000, "TaskRuntime async-question list read after locale reload", 50, context.abortSignal);
    await waitFor(() => fixture.state.threadResumeAcks.length > resumesBeforeLocaleReload &&
        fixture.state.threadReadResponses.length > threadReadsBeforeLocaleReload,
      30_000, "resume and thread/read owner reconciliation after locale reload", 50, context.abortSignal);
    const resumedThread = fixture.state.threadResumeAcks.at(-1);
    const readThread = fixture.state.threadReadResponses.at(-1);
    assert.equal(resumedThread.requestedThreadId, threadStartAck.threadId);
    assert.equal(resumedThread.threadId, threadStartAck.threadId);
    assert.equal(resumedThread.cwd, threadStartAck.cwd,
      "the mock resume response must preserve the creation workspace for this acknowledged thread");
    assert.equal(resumedThread.fixtureRestoredCwd, true,
      "the fixture must explicitly supply the CWD omitted by the JavaScript mock resume response");
    assert.equal(readThread.requestedThreadId, threadStartAck.threadId);
    assert.equal(readThread.threadId, threadStartAck.threadId);
    assert.equal(readThread.cwd, threadStartAck.cwd,
      "the mock thread/read response must preserve the creation workspace for this acknowledged thread");
    assert.equal(readThread.fixtureRestoredCwd, true,
      "the fixture must explicitly supply the CWD omitted by the JavaScript mock read response");
    await Promise.all([
      pendingCard.waitFor({ state: "visible", timeout: 20_000 }),
      failedCard.waitFor({ state: "visible", timeout: 20_000 }),
      unknownCard.waitFor({ state: "visible", timeout: 20_000 }),
    ]);
    await page.waitForFunction(() => document.documentElement.lang === "en", undefined, { timeout: 10_000 });
    assert.equal(await terminalCard.count(), 0, "reloading with a new locale must still hide settled history");
    await setView(page, 390, "light");
    await assertNoHorizontalOverflow(page, 390);
    await capture(page, context, screenshots, "restored-questions-390-light-en.png");
    await setView(page, 320, "light");
    await assertNoHorizontalOverflow(page, 320);
    await capture(page, context, screenshots, "active-questions-320-light-en.png");

    const pendingAnswer = pendingCard.getByRole("textbox").last();
    await pendingAnswer.fill("QUESTION_DRAFT_KEEP");
    await page.getByTestId("message-input").fill("COMPOSER_DRAFT_KEEP");
    assert.equal(await pendingAnswer.inputValue(), "QUESTION_DRAFT_KEEP");
    assert.equal(await page.getByTestId("message-input").inputValue(), "COMPOSER_DRAFT_KEEP");

    fixture.failNextListRead();
    const readsBeforeFailure = fixture.state.listRequests.length;
    await page.getByTestId(`async-question-check-${QUESTION_IDS.unknown}`).click();
    await waitFor(() => fixture.state.listRequests.length > readsBeforeFailure,
      10_000, "unknown question refresh read", 50, context.abortSignal);
    await failedCard.getByTestId("async-question-delivery-error").waitFor({ state: "visible", timeout: 10_000 });
    await failedCard.getByText(/fixture async-question list unavailable/).waitFor({ state: "visible", timeout: 10_000 });
    const retryButton = failedCard.getByTestId("async-question-refresh");
    await retryButton.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await pendingAnswer.inputValue(), "QUESTION_DRAFT_KEEP", "a failed list read must preserve the pending answer draft");
    assert.equal(await page.getByTestId("message-input").inputValue(), "COMPOSER_DRAFT_KEEP", "a failed list read must preserve the ordinary composer draft");
    await setView(page, 320, "dark");
    await failedCard.evaluate(card => card.scrollIntoView({ block: "end" }));
    await assertNoHorizontalOverflow(page, 320);
    await capture(page, context, screenshots, "list-error-retry-320-dark-en.png");
    assert.equal(await failedCard.getByTestId(`async-question-check-${QUESTION_IDS.failed}`).count(), 0,
      "the failed card must expose only the retry next to the list error");

    const readsBeforeRetry = fixture.state.listRequests.length;
    await retryButton.click();
    await waitFor(() => fixture.state.listRequests.length > readsBeforeRetry,
      10_000, "explicit async-question list retry", 50, context.abortSignal);
    await failedCard.getByText(/fixture async-question list unavailable/).waitFor({ state: "hidden", timeout: 10_000 });
    assert.equal(await pendingAnswer.inputValue(), "QUESTION_DRAFT_KEEP", "successful reconciliation must keep the question draft");
    assert.equal(await page.getByTestId("message-input").inputValue(), "COMPOSER_DRAFT_KEEP", "successful reconciliation must keep the composer draft");

    fixture.sendChanged(QUESTION_IDS.pending, "context_applied", 3);
    await pendingCard.waitFor({ state: "hidden", timeout: 10_000 });
    assert.equal(await terminalCard.count(), 0, "settling a question must keep it out of active TaskAgent presentation");
    assert.equal(await page.getByTestId("message-input").inputValue(), "COMPOSER_DRAFT_KEEP", "terminal projection must not clear the composer draft");
    await setView(page, 390, "dark");
    await assertNoHorizontalOverflow(page, 390);
    await capture(page, context, screenshots, "settled-question-390-dark-en.png");
    await setView(page, 320, "light");
    await assertNoHorizontalOverflow(page, 320);
    await capture(page, context, screenshots, "settled-question-320-light-en.png");

    assert.deepEqual(fixture.state.ownerMismatches, [],
      "all initial, retry, and reload question reads must remain bound to the acknowledged thread");
    assert.ok(fixture.state.listRequests.every(request => request.threadId === threadStartAck.threadId),
      "every TaskRuntime list request must remain owned by the thread/start acknowledgement");
    assert.deepEqual(browserErrors, [], "pairing and async-question UI must not emit browser errors");
    assert.ok(suiteSourceAtLoad.equals(await readFile(new URL(import.meta.url))),
      "E2E suite source changed after module load; refusing to claim the loaded source digest as current");
    const evidence = {
      acceptance: "owned Mobile Web root bundle with Modern interface -> welcome -> direct Gateway pairing -> NewTaskDraft creates a real TaskRuntime thread -> production TaskAgent",
      interfaceVersion: "modern",
      modelPolicy: "JavaScript Mock Gateway plus page-scoped asyncQuestion/list and asyncQuestion/changed protocol fixture; no paid model call",
      initialQuestion: "fixture sends a pending asyncQuestion/changed notification only after the authoritative thread/start ACK, then the production TaskRuntime performs its list reconciliation",
      terminalTransition: "fixture-injected asyncQuestion/changed context_applied notification retires the active projection; no asyncQuestion/answer RPC or answer-submission closure is exercised",
      nativeAcceptance: false,
      nativeConnectivity: "explicitly unavailable via KCODER_NATIVE_CONNECTIVITY_BINDING_V1 for this UI-only protocol fixture; no Native SDK is loaded or validated",
      runRoot: context.runRoot,
      workspace: { kind: "RunContext materialized minimal fixture", path: workspace },
      mobileWeb: {
        inputMode: archivePath ? "officially restored source-bound data-only archive" : "fresh RunContext-owned export sealed as data-only archive",
        path: mobileWeb.path,
        sourceIdentity: {
          sourceTreeSha256: sourceIdentity.sourceTreeSha256,
          frozenManifest: sourceManifestEvidence,
          sourceRoots: sourceIdentity.sourceRoots.map(root => ({
            name: root.name,
            sourceRoot: root.sourceRoot,
            destination: root.destination,
            sha256: root.sha256,
            fileCount: root.fileCount,
          })),
        },
        sourceTreeSha256: mobileWeb.sourceTreeSha256,
        buildInputTreeSha256: mobileWeb.buildInputTreeSha256 ?? null,
        bundleSha256: mobileWeb.bundleSha256,
        bundleFileCount: mobileWeb.bundleFileCount,
        archive: archiveEvidence,
      },
      suiteSourceSha256: createHash("sha256").update(suiteSourceAtLoad).digest("hex"),
      gateway: { baseUrl: gateway.baseUrl, port: gateway.port, auth: "RunContext-owned token" },
      fixture: {
        clientOfferedAsyncUserQuestionsV1: fixture.state.clientOfferedCapability,
        mockServerOriginallyProvidedAsyncUserQuestionsV1: fixture.state.mockServerCapability,
        fixtureProvidedAsyncUserQuestionsV1: fixture.state.fixtureProvidedCapability,
        fixtureInitializeSessionIds: fixture.state.initializeSessionIds,
        appServerId: fixture.state.serverId,
        threadStartRequests: fixture.state.threadStartRequests,
        threadStartAcknowledgements: fixture.state.threadStartAcks,
        threadStartCwd: fixture.state.threadStartCwd,
        threadResumeAcknowledgements: fixture.state.threadResumeAcks,
        threadReadResponses: fixture.state.threadReadResponses,
        authoritativeThreadId: threadStartAck.threadId,
        listReads: fixture.state.listRequests,
        ownerMismatches: fixture.state.ownerMismatches,
        notificationStatuses: fixture.state.notifications.map(item => ({ questionId: item.questionId, status: item.status, revision: item.revision })),
      },
      viewportTheme: screenshots,
      browserErrors,
      processUmask: process.umask().toString(8).padStart(4, "0"),
      boundary: "Own Mobile Web root route, not the Gateway /mobile/ production mount; browser TaskScreen acceptance only; Native connectivity explicitly unavailable; not Android/iOS or Native acceptance",
    };
    await context.writeArtifactJson("async-question-retirement-evidence.json", evidence);
    return evidence;
  } catch (error) {
    try {
      const visibleTestIds = await page.locator("[data-testid]").evaluateAll(elements => elements
        .filter(element => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
        })
        .map(element => element.getAttribute("data-testid"))
        .filter(Boolean)
        .slice(0, 160));
      await context.writeArtifactJson("failure-page-diagnostics.json", {
        currentPath: new URL(page.url()).pathname,
        bodyTextSummary: (await page.locator("body").innerText()).slice(0, 2_000),
        visibleTestIds,
        fixture: {
          clientMethods: fixture.state.clientMethods,
          serverResponses: fixture.state.serverResponses,
          clientOfferedAsyncUserQuestionsV1: fixture.state.clientOfferedCapability,
          mockServerOriginallyProvidedAsyncUserQuestionsV1: fixture.state.mockServerCapability,
          fixtureProvidedAsyncUserQuestionsV1: fixture.state.fixtureProvidedCapability,
          fixtureInitializeSessionIds: fixture.state.initializeSessionIds,
          appServerId: fixture.state.serverId,
          threadStartRequests: fixture.state.threadStartRequests,
          threadStartAcknowledgements: fixture.state.threadStartAcks,
          threadStartCwd: fixture.state.threadStartCwd,
          threadResumeAcknowledgements: fixture.state.threadResumeAcks,
          threadReadResponses: fixture.state.threadReadResponses,
          listReads: fixture.state.listRequests,
          ownerMismatches: fixture.state.ownerMismatches,
          notificationStatuses: fixture.state.notifications.map(item => ({ questionId: item.questionId, status: item.status, revision: item.revision })),
          notificationSocketCount: fixture.state.notificationSockets.size,
        },
        browserErrors,
        failure: error instanceof Error ? error.message : String(error),
      });
      await page.screenshot({ path: context.pathInArtifacts("failure-current-page.png"), fullPage: true });
    } catch (diagnosticError) {
      console.warn(`async_question_failure_diagnostics_unavailable: ${diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError)}`);
    }
    throw error;
  } finally {
    await page.close();
  }
});

function createAsyncQuestionFixture() {
  const state = {
    threadId: null,
    serverId: null,
    clientOfferedCapability: false,
    mockServerCapability: false,
    fixtureProvidedCapability: false,
    initializeSessionIds: [],
    clientMethods: [],
    serverResponses: [],
    threadStartRequests: [],
    threadStartAcks: [],
    threadStartCwd: null,
    threadResumeAcks: [],
    threadReadResponses: [],
    listRequests: [],
    ownerMismatches: [],
    notifications: [],
    records: new Map(),
    failNext: false,
    sequence: 0,
    notificationSockets: new Set(),
  };

  const initializeRecords = threadId => {
    const answer = (text, acceptedAtMs) => ({
      submissionId: `saved-${acceptedAtMs}`,
      acceptedAtMs,
      answers: { choice: { selectedOptionIds: [], text } },
    });
    const make = (questionId, status, header, revision, recordAnswer, extra = {}) => ({
      questionId,
      requestId: `request-${questionId}`,
      threadId,
      sourceTurnId: `turn-${questionId}`,
      toolCallId: `tool-${questionId}`,
      revision,
      createdAtMs: 1_800_000_000_001,
      status,
      questions: [{ id: "choice", header, question: `Fixture question for ${header}`, options: [], multiSelect: false }],
      ...(recordAnswer ? { answer: recordAnswer } : {}),
      ...extra,
    });
    state.records = new Map([
      [QUESTION_IDS.terminal, make(QUESTION_IDS.terminal, "context_applied", "已完成问题", 3,
        answer("already complete", 1_800_000_000_100))],
      [QUESTION_IDS.unknown, make(QUESTION_IDS.unknown, "delivery_unknown", "投递结果未知", 3,
        answer("saved unknown answer", 1_800_000_000_101))],
      [QUESTION_IDS.pending, make(QUESTION_IDS.pending, "pending", "退休测试草稿", 1, null)],
      [QUESTION_IDS.failed, make(QUESTION_IDS.failed, "delivery_failed", "投递失败问题", 3,
        answer("saved failed answer", 1_800_000_000_102), { deliveryError: "fixture delivery failed" })],
    ]);
  };

  const sendResult = (socket, id, result) => socket.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
  const sendError = (socket, id, message = "fixture async-question list unavailable") => socket.send(JSON.stringify({
    jsonrpc: "2.0",
    id,
    error: { code: -32603, message },
  }));
  return {
    state,
    async install(page) {
      await page.routeWebSocket("**/rpc*", socket => {
        const upstream = socket.connectToServer();
        const requests = new Map();
        const requestParams = new Map();
        let initialized = false;
        socket.onClose(() => state.notificationSockets.delete(socket));
        socket.onMessage(raw => {
          const frame = parseFrame(raw);
          if (frame?.method) state.clientMethods.push(frame.method);
          if (frame?.method === "initialize") {
            state.clientOfferedCapability = frame.params?.capabilities?.experimental?.asyncUserQuestionsV1 === true;
            requests.set(frame.id, frame.method);
          } else if (frame?.method === "asyncQuestion/list" && frame.id !== undefined) {
            const params = frame.params ?? {};
            const threadId = typeof params.threadId === "string" ? params.threadId : "";
            state.listRequests.push({ threadId, expectedThreadId: state.threadId, includeTerminal: params.includeTerminal === true });
            if (!state.threadId || threadId !== state.threadId) {
              state.ownerMismatches.push({ expectedThreadId: state.threadId, actualThreadId: threadId });
              sendError(socket, frame.id, "fixture async-question owner mismatch");
              return;
            }
            state.notificationSockets.add(socket);
            if (params.includeTerminal !== true) {
              sendError(socket, frame.id);
              return;
            }
            if (state.failNext) {
              state.failNext = false;
              sendError(socket, frame.id);
              return;
            }
            sendResult(socket, frame.id, { threadId, questions: [...state.records.values()] });
            return;
          } else if (frame?.id !== undefined && frame.method) {
            requests.set(frame.id, frame.method);
            requestParams.set(frame.id, frame.params ?? {});
            if (frame.method === "thread/start") {
              state.threadStartRequests.push({ requestId: frame.id, cwd: frame.params?.cwd ?? null });
            }
          }
          upstream.send(raw);
        });
        upstream.onMessage(raw => {
          const frame = parseFrame(raw);
          let responseRaw = raw;
          const requestMethod = requests.get(frame?.id);
          if (requestMethod && frame?.id !== undefined && (frame.result !== undefined || frame.error !== undefined)) {
            state.serverResponses.push({ method: requestMethod, requestId: frame.id, ok: frame.error === undefined });
          }
          if (requests.get(frame?.id) === "thread/start" && frame?.result) {
            const threadId = typeof frame.result.thread?.id === "string" ? frame.result.thread.id : "";
            const startParams = requestParams.get(frame.id) ?? {};
            const cwd = typeof startParams.cwd === "string" ? startParams.cwd : "";
            state.threadStartAcks.push({ requestId: frame.id, threadId, cwd });
            if (!threadId) {
              state.ownerMismatches.push({ expectedThreadId: "thread/start acknowledgement", actualThreadId: threadId });
            } else if (!state.threadId) {
              state.threadId = threadId;
              state.threadStartCwd = cwd || null;
              initializeRecords(threadId);
              if (initialized) state.notificationSockets.add(socket);
            } else if (state.threadId !== threadId) {
              state.ownerMismatches.push({ expectedThreadId: state.threadId, actualThreadId: threadId });
            }
            if (threadId === state.threadId && cwd) {
              responseRaw = JSON.stringify({ ...frame, result: {
                ...frame.result, thread: { ...frame.result.thread, cwd },
              } });
            }
            requests.delete(frame.id);
            requestParams.delete(frame.id);
          }
          if (requests.get(frame?.id) === "thread/resume" && frame?.result) {
            const threadId = typeof frame.result.thread?.id === "string" ? frame.result.thread.id : "";
            const resumeParams = requestParams.get(frame.id) ?? {};
            const requestedThreadId = typeof resumeParams.threadId === "string" ? resumeParams.threadId : "";
            const matchesOwner = initialized && requestedThreadId === state.threadId && threadId === state.threadId && state.threadStartCwd;
            state.threadResumeAcks.push({ requestId: frame.id, requestedThreadId, threadId,
              cwd: matchesOwner ? state.threadStartCwd : frame.result.thread?.cwd ?? null,
              fixtureRestoredCwd: Boolean(matchesOwner && frame.result.thread?.cwd !== state.threadStartCwd) });
            if (matchesOwner) {
              state.notificationSockets.add(socket);
              responseRaw = JSON.stringify({ ...frame, result: { ...frame.result,
                thread: { ...frame.result.thread, cwd: state.threadStartCwd } } });
            } else if (requestedThreadId === state.threadId) {
              state.ownerMismatches.push({ expectedThreadId: state.threadId, actualThreadId: threadId });
            }
            requests.delete(frame.id);
            requestParams.delete(frame.id);
          }
          if (requests.get(frame?.id) === "thread/read" && frame?.result) {
            const readParams = requestParams.get(frame.id) ?? {};
            const requestedThreadId = typeof readParams.threadId === "string" ? readParams.threadId : "";
            const threadId = typeof frame.result.thread?.id === "string" ? frame.result.thread.id : "";
            if (requestedThreadId === state.threadId) {
              const matchesOwner = threadId === state.threadId && state.threadStartCwd;
              state.threadReadResponses.push({ requestId: frame.id, requestedThreadId, threadId,
                cwd: matchesOwner ? state.threadStartCwd : frame.result.thread?.cwd ?? null,
                fixtureRestoredCwd: Boolean(matchesOwner && frame.result.thread?.cwd !== state.threadStartCwd) });
              if (matchesOwner) {
                responseRaw = JSON.stringify({ ...frame, result: { ...frame.result,
                  thread: { ...frame.result.thread, cwd: state.threadStartCwd } } });
              } else {
                state.ownerMismatches.push({ expectedThreadId: state.threadId, actualThreadId: threadId });
              }
            }
            requests.delete(frame.id);
            requestParams.delete(frame.id);
          }
          if (requests.get(frame?.id) === "initialize" && frame?.result) {
            const experimental = frame.result.capabilities?.experimental ?? {};
            const sessionId = typeof frame.result.sessionId === "string" && frame.result.sessionId.length
              ? frame.result.sessionId
              : "mobile-async-question-retirement-fixture";
            state.initializeSessionIds.push(sessionId);
            state.serverId = `server-${sessionId}`;
            state.mockServerCapability = experimental.asyncUserQuestionsV1 === true;
            const patched = {
              ...frame,
              result: {
                ...frame.result,
                sessionId,
                capabilities: {
                  ...(frame.result.capabilities ?? {}),
                  experimental: { ...experimental, asyncUserQuestionsV1: true },
                },
              },
            };
            state.fixtureProvidedCapability = true;
            initialized = true;
            socket.send(JSON.stringify(patched));
            return;
          }
          socket.send(responseRaw);
        });
      });
    },
    failNextListRead() {
      state.failNext = true;
    },
    sendChanged(questionId, status, revision) {
      const previous = state.records.get(questionId);
      assert.ok(previous, `fixture question ${questionId} must exist`);
      const next = {
        ...previous,
        revision,
        status,
        ...(status === "context_applied" && previous.status === "pending"
          ? { answer: {
              submissionId: `fixture-${questionId}-answer`,
              acceptedAtMs: 1_800_000_001_000 + revision,
              answers: { choice: { selectedOptionIds: [], text: "settled by fixture" } },
            } }
          : {}),
      };
      state.records.set(questionId, next);
      state.notifications.push({ questionId, status, revision });
      const params = { threadId: state.threadId, question: next, sequence: ++state.sequence };
      if (state.serverId) params.serverId = state.serverId;
      for (const socket of state.notificationSockets) {
        socket.send(JSON.stringify({ jsonrpc: "2.0", method: "asyncQuestion/changed", params }));
      }
    },
  };
}

function parseFrame(raw) {
  try {
    return JSON.parse(String(raw));
  } catch {
    return null;
  }
}

async function setView(page, width, colorScheme) {
  await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
  await page.emulateMedia({ colorScheme });
  await page.waitForFunction(expected => document.documentElement.style.colorScheme === expected,
    colorScheme, { timeout: 10_000 });
}

async function assertNoHorizontalOverflow(page, width) {
  const actual = await page.evaluate(() => ({ viewport: window.innerWidth, content: document.documentElement.scrollWidth }));
  assert.equal(actual.viewport, width);
  assert.ok(actual.content <= width, `Mobile TaskScreen horizontal overflow: ${JSON.stringify(actual)}`);
}

async function capture(page, context, screenshots, name) {
  const path = context.pathInArtifacts(name);
  await page.screenshot({ path, fullPage: true });
  screenshots.push({ name, path, width: await page.evaluate(() => window.innerWidth), colorScheme: await page.evaluate(() => document.documentElement.style.colorScheme) });
}
