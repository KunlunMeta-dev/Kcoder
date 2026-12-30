import { expect, test } from 'vitest'
import { computerUseConsent } from './computerUseConsent'
import { notifyAccountContextChange } from './accountContextEvents'

test('consent is isolated by target and task, revocable, and cleared on account change', () => {
  const runtime = {}, client = {}
  computerUseConsent.grant('local-consent', 'one', runtime, client)
  expect(computerUseConsent.has('local-consent', 'one')).toBe(true)
  expect(computerUseConsent.has('local-consent', 'two')).toBe(false)
  expect(computerUseConsent.has('remote-consent', 'one')).toBe(false)
  computerUseConsent.revoke('local-consent', 'one')
  expect(computerUseConsent.has('local-consent', 'one')).toBe(false)
  computerUseConsent.grant('local-consent', 'one', runtime, client)
  notifyAccountContextChange('local-consent')
  expect(computerUseConsent.has('local-consent', 'one')).toBe(false)
})

test('the same task can only reuse consent on its original connection generation', () => {
  const runtime = {}
  const client = { diagnosticConnection: { targetId: 'local', connectionId: 'rpc-1-1' } }
  computerUseConsent.grant('local', 'one', runtime, client)
  try {
    expect(computerUseConsent.owns('local', 'one', runtime, client)).toBe(true)
    expect(computerUseConsent.owns('local', 'one', {}, client)).toBe(false)
    expect(computerUseConsent.owns('local', 'one', runtime, {})).toBe(false)
    client.diagnosticConnection = { targetId: 'local', connectionId: 'rpc-1-2' }
    expect(computerUseConsent.has('local', 'one')).toBe(false)
  } finally {
    computerUseConsent.retire(runtime, client)
  }
})
