import { expect, test, vi } from 'vitest'
import {
  ATTACHMENT_CHUNK_BYTES,
  attachmentBase64Size,
  encodeAttachmentBytes,
  stageNewTaskAttachments,
} from './gatewayAttachmentTransfer'
import type { GatewayClient } from './gatewayRuntimeTypes'

const large = {
  filename: 'clipboard.png',
  fileSize: ATTACHMENT_CHUNK_BYTES * 2 + 1,
  contentBase64: 'AQID'.repeat(ATTACHMENT_CHUNK_BYTES * 2 / 3) + 'BA==',
}
const files = new Map(['first', 'second', 'third'].map(path => [path, large]))
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

function target(
  answer: (
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<unknown>,
) {
  const calls: { connection: string; method: string; params: Record<string, unknown> }[] = []
  const client = {
    diagnosticConnection: { connectionId: 'task' },
    request: vi.fn(() => { throw new Error('must not reconnect a transfer') }),
    requestOnConnection(
      connection: string,
      method: string,
      params: Record<string, unknown>,
      options?: { signal?: AbortSignal },
    ) {
      calls.push({ connection, method, params })
      return answer(method, params, options?.signal)
    },
  }
  return { client: client as unknown as GatewayClient, calls, identity: client.diagnosticConnection }
}

test('a failed first file interrupts only the sibling upload and stops the next batch', async () => {
  let started = 0
  let interrupted = false
  const { client, calls } = target(async (method, params, signal) => {
    if (method === 'attachment/upload/start') return { upload_id: String(++started) }
    if (method === 'attachment/upload/chunk') {
      if (params.upload_id === '1') throw new Error('first chunk rejected')
      return new Promise((_, reject) => signal?.addEventListener('abort', () => {
        interrupted = true
        reject(signal.reason)
      }, { once: true }))
    }
    return {}
  })
  await expect(stageNewTaskAttachments(client, files, () => true)).rejects.toThrow('first chunk rejected')
  expect(started).toBe(2)
  expect(interrupted).toBe(true)
  expect(calls.filter(call => call.method === 'attachment/upload/cancel')
    .map(call => call.params.upload_id).sort()).toEqual(['1', '2'])
  expect(calls.every(call => call.connection === 'task')).toBe(true)
  expect(calls.some(call => call.method === 'attachment/upload/finish')).toBe(false)
})

test('a late success after peer failure releases only the confirmed task path', async () => {
  let started = 0
  let finish!: (value: unknown) => void
  const { client, calls } = target(async (method, params) => {
    if (method === 'attachment/upload/start') return { upload_id: String(++started) }
    if (method === 'attachment/upload/finish') {
      if (params.upload_id === '1') throw new Error('first finish failed')
      return new Promise(resolve => { finish = resolve })
    }
    return {}
  })
  const pending = stageNewTaskAttachments(client, files, () => true)
  await tick()
  finish({ path: '/task/confirmed.png' })
  await expect(pending).rejects.toThrow('first finish failed')
  expect(started).toBe(2)
  expect(calls.filter(call => call.method === 'attachment/delete')).toEqual([
    { connection: 'task', method: 'attachment/delete', params: { path: '/task/confirmed.png' } },
  ])
})

test('loss of the original owner prevents further writes even with a late start receipt', async () => {
  let current = true
  const { client, calls, identity } = target(async method => {
    if (method === 'attachment/upload/start') {
      current = false
      identity.connectionId = 'replacement'
      return { upload_id: 'original-upload' }
    }
    return {}
  })
  await expect(stageNewTaskAttachments(client, new Map([['first', large]]), () => current))
    .rejects.toMatchObject({ name: 'AbortError' })
  expect(calls.map(call => call.method)).toEqual(['attachment/upload/start', 'attachment/upload/cancel'])
  expect(calls[1].connection).toBe('task')
  expect(calls[1].params).toEqual({ upload_id: 'original-upload' })
  expect(client.request).not.toHaveBeenCalled()
})

test('a malformed or incomplete encoded file fails before remote allocation', async () => {
  const { client, calls } = target(async () => ({}))
  for (const contentBase64 of ['%%%%', 'AA==', 'AQID'.repeat(65535) + 'AQ==' + 'BA==']) {
    await expect(stageNewTaskAttachments(client, new Map([
      ['first', { ...large, contentBase64 }],
    ]), () => true)).rejects.toThrow()
  }
  expect(calls).toEqual([])
  expect(attachmentBase64Size('AQIDBA==')).toBe(4)
  expect(encodeAttachmentBytes(Uint8Array.of(1, 2, 3, 4))).toBe('AQIDBA==')
})
