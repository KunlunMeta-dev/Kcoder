const successfulOutcomes = new Set(["PASS", "SMOKE", "DIAGNOSTIC_ONLY"]);

export async function capturePrivateMobileFaultDiagnostics({ page, describeVisiblePage, captureScreenshot, redactText }) {
  const result = { pageAtFailure: null };
  const failures = [];
  const failed = (stage, error) => failures.push({ stage, error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 700) });
  let available = false;
  try { available = Boolean(page && !page.isClosed()); }
  catch (error) { failed("page-status", error); }
  if (available) {
    try { result.pageAtFailure = await describeVisiblePage(page); }
    catch (error) { failed("describe-page", error); }
    if (captureScreenshot) {
      try { result.screenshot = await captureScreenshot(); }
      catch (error) { result.screenshot = { artifact: null, status: "capture-failed" }; failed("screenshot", error); }
    }
  } else if (captureScreenshot) {
    result.screenshot = { artifact: null, status: "page-unavailable" };
  }
  if (failures.length) result.diagnosticErrors = failures;
  return result;
}

// Construction starts no resources; callers retain their own scenario exercises.
export function createPrivateMobileFaultCaseRunner({
  selectedFaultScenario, refreshScenarioId, refreshDiagnosticMode, refreshSmokeMode,
  chromium, gateway, network, gatewayCalls, browserErrors, context, rows,
  requiredScenarioFailures, newMobilePage, connectMobile, performance, round,
  waitForGatewayRpcQuiescence, summarizeNetwork, describeVisiblePage,
  closeOwnedMobilePage, persistProgress,
}) {
  const errorText = error => context.redactText(error instanceof Error ? error.message : String(error)).slice(0, 700);
  const coverageOutcome = coverage => {
    if (["FAIL", "PARTIAL", "NOT_RUN"].includes(coverage)) return coverage;
    if (refreshDiagnosticMode) return coverage === "DIAGNOSTIC_ONLY" ? "DIAGNOSTIC_ONLY" : "PARTIAL";
    if (refreshSmokeMode) return coverage === "SMOKE" ? "SMOKE" : "PARTIAL";
    return coverage === "PASS" ? "PASS" : "PARTIAL";
  };

  return async function runCase(scenarioId, delayControl, exercise, {
    skipPageSetup = false, beforeFixtureSessionVisible,
    coverageRequired = scenarioId === refreshScenarioId,
  } = {}) {
    if (selectedFaultScenario && selectedFaultScenario !== scenarioId) return null;
    const row = {
      scenario: scenarioId,
      status: "RUNNING",
      evidenceClass: "real Mobile Web page in isolated Chromium context plus KCODER_STUDIO_MOCK Gateway fixture",
      checks: {},
    };
    const fail = error => {
      row.status = "FAIL";
      row.error ??= errorText(error);
      requiredScenarioFailures.push({ scenario: scenarioId, reason: row.error });
    };
    const scenarioControl = { ...delayControl, delayMs: delayControl.delayMs ?? 0, scenarioId };
    network.currentStage = `fault:${scenarioId}:home`;
    let page;
    const startedAt = performance.now();
    try {
      if (!skipPageSetup) {
        page = await newMobilePage(chromium, network, scenarioControl, gatewayCalls, browserErrors, context);
        await connectMobile(page, gateway, {
          beforeFixtureSessionVisible: beforeFixtureSessionVisible ? () => beforeFixtureSessionVisible(page, row) : undefined,
        });
      }
      await exercise(page, row, scenarioControl);
      row.drain = await waitForGatewayRpcQuiescence(network, 35_000, 200);
      if (coverageRequired) {
        const httpCoverage = summarizeNetwork(network, { scenario: scenarioId }).httpRouteCoverage;
        if (httpCoverage) row.checks.httpRouteCoverage = httpCoverage;
        row.status = coverageOutcome(row.checks.coverageStatus);
        if (httpCoverage && httpCoverage.status !== "PASS" && successfulOutcomes.has(row.status)) row.status = "PARTIAL";
        if (!successfulOutcomes.has(row.status)) {
          requiredScenarioFailures.push({ scenario: scenarioId, reason: `Refresh coverage is ${row.checks.coverageStatus ?? "missing"}; scenario outcome is ${row.status}` });
        }
      } else {
        row.status = row.checks.coverageStatus ?? "PASS";
      }
    } catch (error) {
      // Record the primary failure before diagnostics, which can fail on a crashed page.
      fail(error);
      Object.assign(row, await capturePrivateMobileFaultDiagnostics({
        page, describeVisiblePage, redactText: value => context.redactText(value),
      }));
    } finally {
      row.durationMs = round(performance.now() - startedAt);
      if (page) {
        try {
          await closeOwnedMobilePage(page);
          row.pageCleanup = { status: "CLOSED" };
        } catch (cleanupError) {
          row.pageCleanup = { status: "FAIL", error: errorText(cleanupError) };
          if (row.status !== "FAIL") fail(cleanupError);
        }
      }
      if (!successfulOutcomes.has(row.status)) {
        try { await waitForGatewayRpcQuiescence(network, 2_000, 100); }
        catch (drainError) { row.recoveryDrainError = errorText(drainError); }
      }
      rows.push(row);
      await persistProgress();
    }
    return row;
  };
}
