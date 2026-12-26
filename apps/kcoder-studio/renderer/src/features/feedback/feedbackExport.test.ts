import { Blob as NodeBlob, Buffer } from 'node:buffer'
import JSZip from 'jszip'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createGatewayIpcHandler } from '@/kcoder/gatewayRuntimeInstall'
import { createGatewayPageIpcHandler } from '@/kcoder/gateway/install/ipc'
import { captureFeedbackScreenshot, exportFeedbackBundle, feedbackCapabilities, feedbackPaneOrder, type FeedbackExportRequest } from './feedbackExport'
import type { WorkbenchMessage } from '@/types/workbench'

const state = vi.hoisted(() => ({ host: undefined as unknown }))
vi.mock('@/kcoder/desktopHost', () => ({ desktopHost: () => state.host }))
let archive: NodeBlob
beforeEach(() => {
  state.host = undefined
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.stubGlobal('Blob', NodeBlob)
  // jsdom has no TextEncoder; its Node fallback returns a different realm's array.
  const encoder = new TextEncoder()
  vi.stubGlobal('TextEncoder', class {
    encode(value: string) { return Uint8Array.from(encoder.encode(value)) }
  })
  vi.stubGlobal('URL', { createObjectURL: (blob: NodeBlob) => { archive = blob; return 'blob:http://localhost/feedback' }, revokeObjectURL: vi.fn() })
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
})
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
const request = (patch: Partial<FeedbackExportRequest> = {}): FeedbackExportRequest => ({
  destination: null, includeRuntimeLogs: false, includeTaskInfo: true, includeScreenshot: false,
  includeSystemInfo: true, note: 'https://owned.example/#token=note-secret',
  taskContext: { taskId: 'owned-task', api_key: 'private-key', nested: { KCODER_STUDIO_AUTH_TOKEN: 'private-token' },
    content: 'Authorization: Bearer private-bearer\nhttps://user:password@owned.example/?code=private-code' },
  screenshotDataUrl: null, ...patch,
})
const readArchive = async () => JSZip.loadAsync(Buffer.from(await archive.arrayBuffer()))

test('the pane order is captured before reload, with local aliases and no raw payloads', async () => {
  const first = { id: 'private-call', type: 'tool' as const, toolName: 'private-tool', subtaskId: 'private-subtask',
    toolInput: { command: 'private-command' }, toolOutput: 'private-result', status: 'done' as const, createdAt: 4 }
  const reply: WorkbenchMessage = { id: 'private-reply', role: 'assistant', turnId: 'private-turn',
    attemptId: 'private-attempt', content: 'private-answer', status: 'done', createdAt: '2026-01-01',
    blocks: [{ type: 'thinking', id: 'private-thought', subtaskId: 'private-subtask',
      content: 'private-reasoning', status: 'done', createdAt: 2 }, first, { ...first, id: 'private-next' }] }
  const rows = [...Array<WorkbenchMessage>(9).fill({ ...reply, role: 'user', blocks: [] }), reply,
    { ...reply, id: 'private-history', runtimeMessageIndex: 9, content: '', blocks: [first] }]
  const paneOrder = feedbackPaneOrder(rows)
  rows.pop()
  expect(paneOrder.total).toBe(11)
  expect(paneOrder.tail).toHaveLength(8)
  expect(paneOrder.tail.at(-2)).toMatchObject({ hasBody: true, thinking: 1, tools: 2, calls: [1, 2] })
  expect(paneOrder.tail.at(-1)).toMatchObject({ hasBody: false, index: 9, tools: 1, calls: [1] })
  expect(JSON.stringify(paneOrder)).not.toContain('private-')
  const taskContext = { conversation: { messages: [], paneOrder } }
  await exportFeedbackBundle(request({ taskContext }))
  const file = (await readArchive()).file('context/task.json')!
  expect(JSON.parse(await file.async('string')).conversation.paneOrder).toEqual(paneOrder)
  await exportFeedbackBundle(request({ taskContext, includeTaskInfo: false }))
  expect((await readArchive()).file('context/task.json')).toBeNull()
})

test('optional pane order cannot displace a complete transcript near the archive size limit', async () => {
  const conversation = { messages: [{ content: 'z'.repeat(1024 * 1024 - 160) }], paneOrder: { tail: Array(8).fill({ tools: 1 }) } }
  await exportFeedbackBundle(request({ taskContext: { conversation } }))
  const zip = await readArchive()
  const actual = JSON.parse(await zip.file('context/task.json')!.async('string'))
  expect(actual.conversation.messages[0].content.length).toBe(conversation.messages[0].content.length)
  expect(actual.conversation.paneOrder).toBeUndefined()
})

test.each([createGatewayIpcHandler, createGatewayPageIpcHandler])('real Gateway command adapter exports a readable browser ZIP', async factory => {
  const result = await factory({} as never)('export_feedback_bundle', { request: request() })
  expect(result).toMatchObject({ downloadStatus: 'requested', warnings: [] })
  const zip = await readArchive()
  const task = await zip.file('context/task.json')!.async('string')
  for (const secret of ['private-key', 'private-token', 'private-bearer', 'user:password', 'private-code']) expect(task).not.toContain(secret)
  expect(task).toContain('owned-task')
  expect(await zip.file('report.md')!.async('string')).not.toContain('note-secret')
  expect(JSON.parse(await zip.file('manifest.json')!.async('string')).included).toEqual(['taskInfo', 'systemInfo'])
  expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce()
  expect(feedbackCapabilities()).toEqual({ runtimeLogs: false, screenshot: false })
  expect(() => captureFeedbackScreenshot()).toThrow(/unavailable/)
})

test('private key material is absent from exported notes, nested transcripts, tool data, environment and clipped logs', async () => {
  const key = (label: string, separator = '\n') =>
    [`-----BEGIN ${label}-----`, 'SYNTHETIC_PRIVATE_PAYLOAD', `-----END ${label}-----`].join(separator)
  const openSsh = key('OPENSSH PRIVATE KEY')
  const context = {
    conversation: { messages: [
      { role: 'user', content: `before ${openSsh} after` },
      { role: 'assistant', content: 'safe privateKey=SYNTHETIC_INLINE', blocks: [
        { toolInput: { command: JSON.stringify({ text: openSsh }), ssh_private_key: 'SYNTHETIC_FIELD' },
          toolOutput: [key('RSA PRIVATE KEY', '\r\n'), key('EC PRIVATE KEY')].join('\n') },
        { thinking: openSsh.split('-----END')[0] },
      ] },
    ] },
  }
  state.host = { readFeedbackDiagnostics: async () => ({
    runtimeLogs: openSsh.slice(openSsh.indexOf('SYNTHETIC')) + '\nend of log',
    systemInfo: { details: key('PRIVATE KEY'), key: key('PGP PRIVATE KEY BLOCK') },
  }) }
  await exportFeedbackBundle(request({ taskContext: context, includeRuntimeLogs: true, note: key('ENCRYPTED PRIVATE KEY') }))
  const zip = await readArchive()
  for (const path of ['context/task.json', 'environment.json', 'logs/runtime.log', 'report.md']) {
    const output = await zip.file(path)!.async('string')
    expect(output).not.toMatch(/SYNTHETIC_|PRIVATE KEY/)
    expect(output).toContain('[redacted]')
  }
  expect(await zip.file('context/task.json')!.async('string')).toContain('before [redacted] after')
  expect(await zip.file('logs/runtime.log')!.async('string')).toContain('end of log')
  expect(context.conversation.messages[0].content).toContain('SYNTHETIC_PRIVATE_PAYLOAD')
})

test('desktop ZIP preserves selected host data and reports its download completion receipt', async () => {
  const capture = vi.fn(async () => 'data:image/png;base64,iVBORw0KGgo=')
  const diagnostics = vi.fn(async () => ({ runtimeLogs: '界'.repeat(1024 * 1024) + '\nAuthorization: Bearer log-secret\nCookie: session=private-cookie\n',
    systemInfo: { architecture: 'arm64', version: '2.0.26' } }))
  const download = vi.fn(async () => ({ status: 'completed' }))
  state.host = { captureFeedbackScreenshot: capture, readFeedbackDiagnostics: diagnostics, download }
  const image = await captureFeedbackScreenshot()
  const result = await exportFeedbackBundle(request({ includeScreenshot: true, includeRuntimeLogs: true, screenshotDataUrl: image }))
  expect(result?.downloadStatus).toBe('completed')
  expect(diagnostics).toHaveBeenCalledWith({ runtimeLogs: true, systemInfo: true })
  const zip = await readArchive()
  expect(await zip.file('screenshot.png')!.async('uint8array')).toEqual(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10))
  const logs = await zip.file('logs/runtime.log')!.async('uint8array')
  expect(logs.length).toBeLessThanOrEqual(1024 * 1024)
  expect(new TextDecoder().decode(logs)).not.toMatch(/log-secret|private-cookie/)
  expect(JSON.parse(await zip.file('environment.json')!.async('string')).architecture).toBe('arm64')
  expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled()
})

test('unavailable options are explicit and unselected task content is never serialized', async () => {
  const result = await exportFeedbackBundle(request({ includeTaskInfo: false, includeRuntimeLogs: true, includeScreenshot: true }))
  expect(result?.warnings).toEqual(['RUNTIME_LOGS_UNAVAILABLE', 'SCREENSHOT_UNAVAILABLE'])
  const zip = await readArchive()
  expect(zip.file('context/task.json')).toBeNull()
  expect(zip.file('screenshot.png')).toBeNull()
})

test('partial ZIP marks unreadable task context as omitted', async () => {
  const result = await exportFeedbackBundle(request({ taskContext: null }))
  expect(result?.warnings).toEqual(['TASK_CONTEXT_UNAVAILABLE'])
  const zip = await readArchive()
  expect(zip.file('context/task.json')).toBeNull()
  expect(JSON.parse(await zip.file('manifest.json')!.async('string'))).toMatchObject({
    included: ['systemInfo'], warnings: ['TASK_CONTEXT_UNAVAILABLE'],
  })
  await expect(exportFeedbackBundle(request({ taskContext: null, includeSystemInfo: false })))
    .rejects.toThrow('The complete task transcript is unavailable')
})

test('cancelled and interrupted desktop downloads never report export success', async () => {
  state.host = { download: async () => ({ status: 'cancelled' }) }
  expect(await exportFeedbackBundle(request())).toBeNull()
  state.host = { download: async () => ({ status: 'interrupted' }) }
  await expect(exportFeedbackBundle(request())).rejects.toThrow(/interrupted/)
})

test('context and note limits reject oversized diagnostic requests', async () => {
  await expect(exportFeedbackBundle(request({ note: 'x'.repeat(16385) }))).rejects.toThrow(/Invalid/)
  await expect(exportFeedbackBundle(request({ taskContext: 'x'.repeat(1024 * 1024 + 1) }))).rejects.toThrow(/exceeds/)
})

test('oversized tool history keeps selected diagnostics and only aggregate transcript counts', async () => {
  const taskContext = { conversation: { messages: [
    { role: 'system', peerAgent: { sourceThreadId: 'private-thread' }, content: 'private-body' },
    { role: 'assistant', content: 'private-reply', blocks: [{ output: '图'.repeat(400000) }] },
  ] } }
  const result = await exportFeedbackBundle(request({ taskContext }))
  expect(result?.warnings).toEqual(['TASK_CONTEXT_TOO_LARGE'])
  const zip = await readArchive()
  expect(zip.file('context/task.json')).toBeNull()
  expect(zip.file('environment.json')).not.toBeNull()
  expect(JSON.parse(await zip.file('context/transcript-summary.json')!.async('string'))).toEqual({
    messages: 2, peerMessages: 1, assistantMessagesWithText: 1,
  })
  expect(JSON.parse(await zip.file('manifest.json')!.async('string')).included).toEqual(['taskSummary', 'systemInfo'])
  await expect(exportFeedbackBundle(request({ taskContext, includeSystemInfo: false }))).rejects.toThrow(/exceeds/)
})

test('HTTP clients can export when randomUUID is unavailable', async () => {
  vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => bytes.fill(17) })
  const result = await exportFeedbackBundle(request())
  expect(result?.reportId).toBe('KC-11111111-1111-4111-9111-111111111111')
})
