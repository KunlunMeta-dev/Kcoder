const methods = new Set(['initialize', 'thread/start', 'integrations/scope/read',
  'group/create', 'group/validate', 'group/read', 'group/list'])
const stages = ['admitted', 'forwarded', 'responded']
let nextBroker = 0

/** Opt-in, bounded transport timings. Never retain request IDs, parameters or bodies. */
export function createBrokerRequestObservation({
  enabled = process.env.KCODER_E2E_AUTH_OBSERVE === '1',
  now = () => performance.now(), wallNow = () => Date.now(),
  emit = value => console.warn(JSON.stringify(value)),
} = {}) {
  const broker = enabled ? ++nextBroker : 0
  const tickets = new WeakMap()
  let count = 0
  const mark = (ticket, stage) => {
    const value = ticket && tickets.get(ticket)
    if (!value || stages.indexOf(stage) !== value.nextStage) return
    value.nextStage++
    try {
      emit({ event: 'gateway_rpc_observed', broker, request: value.request,
        method: value.method, stage, atMs: Math.max(0, Math.round(wallNow())),
        elapsedMs: Math.max(0, Math.round(now() - value.started)) })
    } catch { /* Diagnostics cannot change the request outcome. */ }
    if (stage === 'responded') tickets.delete(ticket)
  }
  return Object.freeze({
    begin(method) {
      if (!enabled || !methods.has(method) || count >= 128) return undefined
      const ticket = Object.freeze({})
      tickets.set(ticket, { method, request: ++count, started: now(), nextStage: 0 })
      mark(ticket, 'admitted')
      return ticket
    },
    mark,
  })
}
