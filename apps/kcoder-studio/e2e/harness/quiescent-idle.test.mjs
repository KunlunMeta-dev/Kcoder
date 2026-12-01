import assert from 'node:assert/strict'
import test from 'node:test'
import { observeQuiescentIdle, QUIESCENT_IDLE_BUDGET_MS } from './quiescent-idle.mjs'

function fixture() {
  let time = 0
  const current = { requests: 0, pending: 0, lastRequestAt: 0 }
  return { current, now: () => time, advance: ms => { time += ms },
    sleep: async ms => { time += ms }, activity: () => ({ ...current }) }
}

test('sampling starts after a quiet interval and retains the actual Native observation', async () => {
  const f = fixture()
  const result = await observeQuiescentIdle({ ...f, capture: async () => {
    f.advance(2200)
    return { readOperations: 592, writeOperations: 0, cpuSeconds: 0.2 }
  } })
  assert.equal(result.quiescent, true)
  assert.equal(result.samples[0].startedAtMs, 500)
  assert.equal(result.samples[0].endedAtMs, 2700)
  assert.equal(result.samples[0].observation.readOperations, 592)
})

test('UI activity invalidates a sample, remains recorded, and never resets the original budget', async () => {
  const f = fixture()
  let count = 0
  const result = await observeQuiescentIdle({ ...f, capture: async () => {
    if (count++ === 0) {
      f.advance(1000)
      f.current.requests++
      f.current.lastRequestAt = f.now()
    }
    f.advance(2200)
    return { attempt: count }
  } })
  assert.equal(result.quiescent, true)
  assert.equal(result.acceptedSample, 1)
  assert.equal(result.samples.length, 2)
  assert.equal(result.samples[0].uiRequestsDuringSample, 1)
  assert.deepEqual(result.samples.map(sample => sample.observation.attempt), [1, 2])
  assert.equal(result.readinessBudgetMs, 10_000)
  assert.ok(result.elapsedMs <= QUIESCENT_IDLE_BUDGET_MS)
})

test('continuously pending requests exhaust one fixed deadline without probing Native', async () => {
  const f = fixture()
  f.current.pending = 1
  let captures = 0
  const result = await observeQuiescentIdle({ ...f, capture: async () => { captures++ } })
  assert.equal(captures, 0)
  assert.equal(result.quiescent, false)
  assert.equal(result.elapsedMs, 10_000)
  assert.deepEqual(result.samples, [])
})

test('the original readiness deadline does not cut short a probe already acquired in time', async () => {
  const f = fixture()
  const late = await observeQuiescentIdle({ ...f, capture: async () => { f.advance(10_000); return {} } })
  assert.equal(late.quiescent, true)
  assert.equal(late.readyAtMs, 500)
  assert.equal(late.samples[0].readyWithinBudget, true)
  assert.equal(late.elapsedMs, 10_500)
  const pending = fixture()
  const result = await observeQuiescentIdle({ ...pending, capture: async () => {
    pending.advance(2200)
    pending.current.pending = 1
    return {}
  } })
  assert.equal(result.quiescent, false)
  assert.equal(result.samples[0].pendingAfter, 1)
})

test('interrupted samples cannot reset the readiness deadline to start another probe', async () => {
  const f = fixture()
  let count = 0
  const result = await observeQuiescentIdle({ ...f, capture: async () => {
    f.advance(++count === 1 ? 4000 : 6000)
    if (count <= 2) {
      f.current.requests++
      f.current.lastRequestAt = f.now()
    }
    return { attempt: count }
  } })
  assert.equal(result.quiescent, false)
  assert.equal(result.readinessBudgetMs, 10_000)
  assert.equal(result.samples.length, 2)
  assert.equal(count, 2)
  assert.equal(result.acceptedSample, null)
})

test('probe failures propagate and cannot be retried as a successful observation', async () => {
  const f = fixture()
  let count = 0
  await assert.rejects(observeQuiescentIdle({ ...f, capture: async () => {
    count++
    throw new Error('Owned counter capture failed')
  } }), /Owned counter capture failed/)
  assert.equal(count, 1)
})
