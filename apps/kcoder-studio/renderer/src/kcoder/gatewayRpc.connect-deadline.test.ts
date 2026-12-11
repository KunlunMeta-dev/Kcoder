import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  GATEWAY_ACCEPT_TIMEOUT_MS,
  GATEWAY_INITIALIZE_TIMEOUT_MS,
  GatewayRpcClient,
} from './gatewayRpc'

vi.mock('./gatewayLoginNavigation', () => ({ navigateGatewayLogin: vi.fn() }))

/** Opens only when told to, like a Gateway still starting the socket's Native. */
class SlowSocket extends EventTarget {
  static instances: SlowSocket[] = []
  static answer = true
  readonly url: string
  readyState = WebSocket.CONNECTING
  constructor(url: string | URL) {
    super()
    this.url = String(url)
    SlowSocket.instances.push(this)
  }
  open() {
    this.readyState = WebSocket.OPEN
    this.dispatchEvent(new Event('open'))
  }
  send(raw: string) {
    const request = JSON.parse(raw) as { id?: number; method?: string }
    if (request.method !== 'initialize' || request.id === undefined || !SlowSocket.answer) return
    const result = { protocolVersion: '2026-07-27', capabilities: { experimental: {} } }
    queueMicrotask(() =>
      this.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({ jsonrpc: '2.0', id: request.id, result }),
        })
      )
    )
  }
  close() {
    this.readyState = WebSocket.CLOSED
    this.dispatchEvent(new Event('close'))
  }
}

function client() {
  return new GatewayRpcClient('local', 'fixture-token', SlowSocket as unknown as typeof WebSocket)
}

describe('Gateway connect deadline', () => {
  afterEach(() => {
    vi.useRealTimers()
    SlowSocket.instances = []
    SlowSocket.answer = true
  })

  test('a slow first Native start does not use up the initialize limit', async () => {
    vi.useFakeTimers()
    const rpc = client()
    let settled: 'ok' | unknown = undefined
    const connecting = rpc.connect().then(
      () => (settled = 'ok'),
      error => (settled = error)
    )
    // The original one-minute socket deadline has passed by the time the Gateway accepts.
    await vi.advanceTimersByTimeAsync(90_000)
    expect(settled).toBeUndefined()
    SlowSocket.instances[0].open()
    await vi.advanceTimersByTimeAsync(0)
    await connecting
    expect(settled).toBe('ok')
    rpc.close()
  })

  test('a socket the Gateway never accepts still fails', async () => {
    vi.useFakeTimers()
    const rpc = client()
    const connecting = rpc.connect().catch(error => error)
    await vi.advanceTimersByTimeAsync(GATEWAY_ACCEPT_TIMEOUT_MS + 1)
    await expect(connecting).resolves.toMatchObject({ message: 'Gateway connection timed out' })
  })

  test('an accepted socket that never initializes fails after its own limit', async () => {
    vi.useFakeTimers()
    SlowSocket.answer = false
    const rpc = client()
    let failure: unknown
    const connecting = rpc.connect().catch(error => (failure = error))
    await vi.advanceTimersByTimeAsync(GATEWAY_ACCEPT_TIMEOUT_MS - 1_000)
    SlowSocket.instances[0].open()
    expect(GATEWAY_INITIALIZE_TIMEOUT_MS).toBe(600_000)
    await vi.advanceTimersByTimeAsync(GATEWAY_INITIALIZE_TIMEOUT_MS - 1)
    expect(failure).toBeUndefined()
    await vi.advanceTimersByTimeAsync(2)
    await connecting
    expect(failure).toMatchObject({ message: 'Gateway connection timed out' })
  })
})
