import assert from 'node:assert/strict'
import test from 'node:test'
import { createBrokerRequestObservation } from './broker-request-observation.mjs'

test('disabled observations do not inspect clocks or emit records', () => {
  const unexpected = () => { throw new Error('unexpected observation') }
  const observer = createBrokerRequestObservation({ enabled: false,
    now: unexpected, wallNow: unexpected, emit: unexpected })
  assert.equal(observer.begin('group/create'), undefined)
  observer.mark(undefined, 'forwarded')
})

test('fixed transport stages retain timing and no caller-controlled identities or content', () => {
  let time = 10
  const records = []
  const observer = createBrokerRequestObservation({ enabled: true,
    now: () => time, wallNow: () => 1000 + time, emit: value => records.push(value) })
  assert.equal(observer.begin('secret-method-or-question'), undefined)
  const ticket = observer.begin('group/create')
  assert.deepEqual(ticket, {})
  observer.mark({}, 'forwarded')
  observer.mark(ticket, 'responded')
  time += 2.4
  observer.mark(ticket, 'forwarded')
  observer.mark(ticket, 'forwarded')
  time += 1700
  observer.mark(ticket, 'responded')
  observer.mark(ticket, 'responded')
  assert.deepEqual(records.map(({ stage, elapsedMs }) => [stage, elapsedMs]),
    [['admitted', 0], ['forwarded', 2], ['responded', 1702]])
  for (const record of records) {
    assert.deepEqual(Object.keys(record).sort(),
      ['atMs', 'broker', 'elapsedMs', 'event', 'method', 'request', 'stage'])
    assert.equal(record.request, 1)
    assert.ok(Number.isSafeInteger(record.broker))
    assert.equal(record.method, 'group/create')
  }
})

test('observations are bounded independently of arbitrary request traffic', () => {
  const records = []
  const observer = createBrokerRequestObservation({ enabled: true, emit: value => records.push(value) })
  for (let i = 0; i < 1000; i++) {
    const ticket = observer.begin('group/read')
    observer.mark(ticket, 'forwarded')
    observer.mark(ticket, 'responded')
    if (i >= 128) assert.equal(ticket, undefined)
  }
  assert.equal(records.length, 128 * 3)
})

test('diagnostic sink failures cannot replace forwarding or its result', () => {
  const observer = createBrokerRequestObservation({ enabled: true,
    emit: () => { throw new Error('broken diagnostic sink') } })
  const ticket = observer.begin('integrations/scope/read')
  assert.ok(ticket)
  observer.mark(ticket, 'forwarded')
  observer.mark(ticket, 'responded')
})
