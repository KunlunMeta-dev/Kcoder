import { expect, test, vi } from 'vitest'
import { readWorkspaceHtmlPreview } from './workspace-html-preview'
import { exceedsHtmlPreviewBudget } from '@/components/chat/assistantMarkdownLinks'

const path = '/owned/report.html'
const content = 'x'.repeat(1024 * 1024 - 1) + '中' + 'y'.repeat(439980) + '<p>end</p>'
const bytes = Buffer.from(content)
const file = { path, name: 'report.html', content: 'prefix', size: bytes.length, editable: false,
  truncated: true, revision: 'prefix-hash', modifiedAt: '123' }
const chunk = (offset: number) => ({
  path, name: file.name, offset, size: bytes.length, modifiedAt: '123', revision: 'original',
  contentBase64: bytes.subarray(offset, offset + 1024 * 1024).toString('base64'),
  eof: offset + 1024 * 1024 >= bytes.length,
})

test('reassembles an HTML report including UTF-8 split across chunks in the owning workspace', async () => {
  const readWorkspaceFileChunk = vi.fn(async (_device: string, _path: string, offset: number) => chunk(offset))
  const result = await readWorkspaceHtmlPreview({ readWorkspaceTextFile: async () => file, readWorkspaceFileChunk },
    'remote', path, ['/owned'], () => true)
  expect(result.content === content).toBe(true)
  expect(result.truncated).toBe(false)
  expect(result.editable).toBe(false)
  expect(readWorkspaceFileChunk.mock.calls).toEqual([
    ['remote', path, 0, undefined, '/owned'], ['remote', path, 1024 * 1024, 'original', '/owned'],
  ])
})

test('accepts exactly 32 MiB and rejects larger reports before requesting chunks', async () => {
  const exact = 'a'.repeat(32 * 1024 * 1024 - 3) + '中'
  expect(exceedsHtmlPreviewBudget(exact)).toBe(false)
  expect(exceedsHtmlPreviewBudget(exact + 'a')).toBe(true)
  const readWorkspaceFileChunk = vi.fn()
  const result = await readWorkspaceHtmlPreview({ readWorkspaceTextFile: async () => ({ ...file, size: 32 * 1024 * 1024 + 1 }), readWorkspaceFileChunk },
    'remote', path, [], () => true)
  expect(result.truncated).toBe(true)
  expect(readWorkspaceFileChunk).not.toHaveBeenCalled()
})

test('rejects mixed revisions and stops when the pane changes owner', async () => {
  const readWorkspaceTextFile = async () => file
  const readWorkspaceFileChunk = vi.fn(async (_device: string, _path: string, offset: number) =>
    ({ ...chunk(offset), revision: offset ? 'changed' : 'original' }))
  await expect(readWorkspaceHtmlPreview({readWorkspaceTextFile, readWorkspaceFileChunk}, 'remote', path, [], () => true))
    .rejects.toThrow(/workspace_file_changed/)
  readWorkspaceFileChunk.mockClear()
  await expect(readWorkspaceHtmlPreview({readWorkspaceTextFile, readWorkspaceFileChunk}, 'remote', path, [],
    () => readWorkspaceFileChunk.mock.calls.length === 0)).rejects.toMatchObject({name:'AbortError'})
  expect(readWorkspaceFileChunk).toHaveBeenCalledOnce()
})
