import assert from 'node:assert/strict'

export const QUIESCENT_IDLE_BUDGET_MS = 10_000
const QUIET_MS = 500

/** Acquire quiescence within the original wait budget, then observe the whole probe. */
export async function observeQuiescentIdle({ capture, activity,
  now = () => performance.now(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const started = now()
  const deadline = started + QUIESCENT_IDLE_BUDGET_MS
  const samples = []
  const readActivity = () => {
    const value = activity()
    assert.ok(Number.isSafeInteger(value.requests) && value.requests >= 0)
    assert.ok(Number.isSafeInteger(value.pending) && value.pending >= 0)
    assert.ok(Number.isFinite(value.lastRequestAt) && value.lastRequestAt >= 0)
    return value
  }
  while (now() < deadline) {
    const before = readActivity()
    if (before.pending !== 0 || now() - before.lastRequestAt < QUIET_MS) {
      await sleep(Math.min(50, deadline - now()))
      continue
    }
    const capturedAt = now()
    if (capturedAt >= deadline) break
    const observation = await capture()
    const ended = now()
    const after = readActivity()
    assert.ok(after.requests >= before.requests, 'The owned request counter must not reset')
    const sample = {
      startedAtMs: capturedAt - started, endedAtMs: ended - started,
      pendingBefore: before.pending, pendingAfter: after.pending,
      uiRequestsDuringSample: after.requests - before.requests,
      readyWithinBudget: capturedAt < deadline, observation,
    }
    samples.push(sample)
    if (sample.pendingAfter === 0 && sample.uiRequestsDuringSample === 0)
      return { quiescent: true, acceptedSample: samples.length - 1,
        readinessBudgetMs: QUIESCENT_IDLE_BUDGET_MS, readyAtMs: capturedAt - started,
        elapsedMs: ended - started, samples }
    // A probe is read-only. A busy sample remains evidence; only an actual
    // quiet candidate may start within this same original readiness budget.
    if (now() < deadline) await sleep(Math.min(50, deadline - now()))
  }
  return { quiescent: false, acceptedSample: null, readinessBudgetMs: QUIESCENT_IDLE_BUDGET_MS,
    elapsedMs: now() - started, samples }
}
