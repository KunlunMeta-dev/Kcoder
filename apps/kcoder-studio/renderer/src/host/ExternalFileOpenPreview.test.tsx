import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { ExecutorCommandClient } from '@/api/executorAccess'
import type { DesktopFileOpenRequest } from '@/kcoder/desktopHost'
import { ExternalFileOpenPreview } from './ExternalFileOpenPreview'
import { useExternalFileDock } from './externalFileDock'
import { localExternalFilePreview, locateExternalFile, readExternalFile } from './externalFileOpen'

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { resolvedLanguage: 'zh-CN' } }),
}))
vi.mock('@pierre/diffs/react', () => ({
  CodeView: ({ items }: { items: { file: { contents: string } }[] }) => <pre>{items[0].file.contents}</pre>,
}))
vi.mock('@/components/layout/workspace-panels/WorkspaceTextFileEditor', () => ({
  WorkspaceTextFileEditor: ({ value, onChange, onSave }: {
    value: string; onChange: (value: string) => void; onSave: () => void
  }) => (
    <textarea
      data-testid="test-file-editor"
      value={value}
      onChange={event => onChange(event.target.value)}
      onKeyDown={event => {
        if ((event.ctrlKey || event.metaKey) && event.key === 's') onSave()
      }}
    />
  ),
}))

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  delete (window as Window & { kcoderDesktopHost?: unknown }).kcoderDesktopHost
})

function fixture(path: string, content: string) {
  let pending: DesktopFileOpenRequest[] = [{ id: 'first', deliveryId: 'initial', path, localTargetIds: ['native-local'] }]
  const acknowledge = vi.fn(async () => {
    pending = []
    return { status: 'opened' }
  })
  const execute = vi.fn<ExecutorCommandClient['executeCommand']>(async (_device, command) => {
    const registered = { root: '/project', rootIdentity: 'unix:1:5' }
    return {
      success: true, stderr: '',
      stdout: command.command_key === 'workspace_external_file_locate'
        ? { ...registered, relative: path.split('/').at(-1) }
        : { ...registered, contentBase64: btoa(content), size: content.length, revision: 'rev1', offset: 0, eof: true },
    }
  })
  Object.assign(window, {
    kcoderDesktopHost: {
      takeFileOpenRequests: async () => pending,
      bindFileOpenRequest: vi.fn(async () => true),
      acknowledgeFileOpen: acknowledge,
      onFileOpen: () => () => {},
    },
  })
  const commands = { executeCommand: execute } as unknown as ExecutorCommandClient
  return { execute, acknowledge, commands, onError: vi.fn() }
}

function localFixture(path: string, content: Uint8Array<ArrayBuffer>, editable = false) {
  let pending: DesktopFileOpenRequest[] = [{
    id: 'local-file', deliveryId: 'local-delivery', path, localTargetIds: [], localPreview: true,
  }]
  const take = vi.fn(async () => pending)
  const bind = vi.fn(async () => true)
  const readLocal = vi.fn(async () => ({ bytes: content, editable }))
  const save = vi.fn(async () => {})
  const release = vi.fn(async () => {})
  const acknowledge = vi.fn(async ({ status }: { status: 'opened' | 'cancelled' | 'rejected' }) => {
    pending = []
    return { status }
  })
  Object.assign(window, {
    kcoderDesktopHost: {
      takeFileOpenRequests: take,
      bindFileOpenRequest: bind,
      readLocalFileOpen: readLocal,
      saveLocalFileOpen: save,
      releaseLocalFileOpen: release,
      acknowledgeFileOpen: acknowledge,
      onFileOpen: () => () => {},
    },
  })
  return { bind, readLocal, acknowledge, save, release }
}

test('a Markdown association displays static HTML and acknowledges a specific read-only binding', async () => {
  const source = '# Heading\n\n[Remote](https://example.invalid) ![Image](https://example.invalid/image.png)\n\n<script>alert(1)</script>'
  const f = fixture('/project/test.markdown', source)
  f.acknowledge.mockRejectedValueOnce(new Error('receipt lost'))
  render(<ExternalFileOpenPreview commands={f.commands} onError={f.onError} />)

  await screen.findByRole('heading', { name: 'Heading' })
  const dialog = screen.getByRole('dialog')
  expect(dialog.querySelector('script, img, a')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'workbench.external_file_source' }))
  expect(dialog.querySelector('pre')?.textContent).toBe(source)
  await waitFor(() => expect(f.acknowledge).toHaveBeenCalledTimes(2), { timeout: 2200 })
  expect(f.acknowledge.mock.calls[0]).toEqual(f.acknowledge.mock.calls[1])
  expect(f.acknowledge).toHaveBeenCalledWith({
    id: 'first', deliveryId: 'initial', status: 'opened',
    serverId: 'native-local', workspaceRoot: '/project', rootIdentity: 'unix:1:5',
  })
  expect(f.execute).toHaveBeenCalledTimes(2)
})

test('an HTML association renders the browser preview without navigating to a local URL', async () => {
  const source = '<h1>Hello</h1><img src="https://example.invalid/image.png"><script>alert(1)</script>'
  const f = fixture('/project/index.html', source)
  render(<ExternalFileOpenPreview commands={f.commands} onError={f.onError} />)

  const preview = await screen.findByTestId('workspace-browser-document')
  const frame = await within(preview).findByTestId('workspace-browser-document-frame')
  expect(f.execute).toHaveBeenCalledTimes(2)
  expect(frame).toHaveAttribute('sandbox', '')
  expect(frame).not.toHaveAttribute('src')
  expect(frame.getAttribute('srcdoc')).toContain('<h1>Hello</h1>')
  expect(frame.getAttribute('srcdoc')).not.toContain('<script')
  expect(preview.querySelector('script, img, pre')).toBeNull()
  await waitFor(() => expect(f.acknowledge).toHaveBeenCalledTimes(1))
})

function ActivePane({ active = true, dirty = false }: { active?: boolean; dirty?: boolean }) {
  const dock = useExternalFileDock(active, () => !dirty)
  return dock && <div ref={node => dock.attach(node)} data-tab={dock.view} data-testid="file-slot" />
}

test.each(['page.HTML', 'report.htm'])('docks %s into the active browser and keeps its editor lease', async name => {
  const f = localFixture('C:\\Local\\' + name, new TextEncoder().encode('<h1>Before</h1>'), true)
  render(<>
    <ActivePane active={false} />
    <ActivePane />
    <ExternalFileOpenPreview />
  </>)
  const slot = await screen.findByTestId('file-slot')
  await waitFor(() => expect(within(slot).getByTestId('workspace-browser-document-frame').getAttribute('srcdoc')).toContain('Before'))
  expect(slot).toHaveAttribute('data-tab', 'browser')
  expect(screen.queryByRole('dialog')).toBeNull()
  const edit = within(slot).getByRole('button', { name: 'workbench.workspace_file_edit' })
  await waitFor(() => expect(edit).toBeEnabled())
  fireEvent.click(edit)
  fireEvent.change(screen.getByTestId('test-file-editor'), { target: { value: '<h1>After</h1>' } })
  fireEvent.click(screen.getByRole('button', { name: 'workbench.workspace_file_save' }))
  const renderButton = screen.getByRole('button', { name: 'workbench.external_file_render' })
  await waitFor(() => expect(renderButton).toBeEnabled())
  fireEvent.click(renderButton)
  expect(within(slot).getByTestId('workspace-browser-document-frame').getAttribute('srcdoc')).toContain('After')
  expect(f.readLocal).toHaveBeenCalledTimes(1)
  expect(f.save).toHaveBeenCalledExactlyOnceWith({ id: 'local-file', deliveryId: 'local-delivery', content: '<h1>After</h1>' })
  fireEvent.click(within(slot).getByRole('button', { name: 'workbench.external_file_close' }))
  await waitFor(() => expect(f.release).toHaveBeenCalledTimes(1))
  expect(screen.queryByTestId('file-slot')).toBeNull()
})

test('a cold Markdown preview moves into the files tab without rereading the file', async () => {
  const f = localFixture('C:\\Local\\guide.md', new TextEncoder().encode('# First page'))
  const view = render(<><ExternalFileOpenPreview /><ActivePane active={false} /></>)
  await screen.findByRole('heading', { name: 'First page' })
  view.rerender(<><ExternalFileOpenPreview /><ActivePane dirty /></>)
  expect(screen.queryByTestId('file-slot')).toBeNull()
  view.rerender(<><ExternalFileOpenPreview /><ActivePane /></>)
  const slot = await screen.findByTestId('file-slot')
  expect(slot).toHaveAttribute('data-tab', 'files')
  expect(within(slot).getByRole('heading', { name: 'First page' })).toBeVisible()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(f.readLocal).toHaveBeenCalledTimes(1)
  expect(f.acknowledge).toHaveBeenCalledTimes(1)
})

test('closing a pane keeps an unsaved external edit under its original delivery until the user decides', async () => {
  const f = localFixture('C:\\Local\\readme.md', new TextEncoder().encode('# Example'), true)
  const view = render(<><ExternalFileOpenPreview /><ActivePane /><ActivePane /></>)
  const slot = await screen.findByTestId('file-slot')
  const edit = within(slot).getByRole('button', { name: 'workbench.workspace_file_edit' })
  await waitFor(() => expect(edit).toBeEnabled())
  fireEvent.click(edit)
  fireEvent.change(screen.getByTestId('test-file-editor'), { target: { value: '# My draft' } })
  view.rerender(<><ExternalFileOpenPreview /></>)
  const confirm = await screen.findByTestId('external-file-unsaved-dialog')
  expect(f.release).not.toHaveBeenCalled()
  expect(f.save).not.toHaveBeenCalled()
  fireEvent.click(within(confirm).getByText('workbench.cancel'))
  expect(screen.getByTestId('test-file-editor')).toHaveValue('# My draft')
  fireEvent.click(screen.getByRole('button', { name: 'workbench.external_file_close' }))
  const retry = await screen.findByTestId('external-file-unsaved-dialog')
  fireEvent.click(within(retry).getByText('workbench.workspace_file_save'))
  await waitFor(() => expect(f.release).toHaveBeenCalledTimes(1))
  expect(f.save).toHaveBeenCalledExactlyOnceWith({
    id: 'local-file', deliveryId: 'local-delivery', content: '# My draft',
  })
  expect(f.acknowledge).toHaveBeenCalledTimes(1)
  expect(f.readLocal).toHaveBeenCalledTimes(1)
})

test('a large UTF-8 HTML file checks desktop isolation and falls back when unavailable', async () => {
  const source = '<p>' + '中'.repeat(490_000) + '</p><h1>End of file</h1>'
  localFixture('C:\\Local\\large.html', new TextEncoder().encode(source))
  const getCapabilities = vi.fn().mockResolvedValue({ isolatedHtml: false })
  Object.assign((window as Window & { kcoderDesktopHost?: object }).kcoderDesktopHost!, {
    htmlPreview: { getCapabilities, onRevoked: () => () => {} },
  })
  render(<ExternalFileOpenPreview />)
  const frame = await screen.findByTestId('workspace-browser-document-frame')
  expect(frame).toHaveAttribute('sandbox', '')
  expect(frame.getAttribute('srcdoc')).toContain('<h1>End of file</h1>')
  expect(getCapabilities).toHaveBeenCalledOnce()
})

test('a file outside the registered roots reports how to open its folder without issuing a read', async () => {
  const f = fixture('/outside/test.txt', 'secret')
  f.execute.mockRejectedValueOnce(new Error('external_file_outside_workspace'))
  render(<ExternalFileOpenPreview commands={f.commands} onError={f.onError} />)

  await waitFor(() => expect(f.onError).toHaveBeenCalledWith('workbench.external_file_outside_workspace'))
  expect(f.acknowledge).toHaveBeenCalledWith({ id: 'first', deliveryId: 'initial', status: 'rejected' })
  expect(f.execute).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('a Windows file opens directly from the desktop receipt while the workbench has no matching target', async () => {
  const source = '# 本机预览\n\n[Remote](https://example.invalid) <script>alert(1)</script>'
  const f = localFixture('C:\\Unregistered Folder\\说明 文件.md', new TextEncoder().encode(source))
  const execute = vi.fn<ExecutorCommandClient['executeCommand']>()
  const commands = { executeCommand: execute } as unknown as ExecutorCommandClient
  f.acknowledge.mockRejectedValueOnce(new Error('receipt lost'))
  render(<>
    <ExternalFileOpenPreview />
    <ExternalFileOpenPreview commands={commands} onError={vi.fn()} />
  </>)

  await screen.findByRole('heading', { name: '本机预览' })
  expect(screen.getByRole('dialog')).toHaveAccessibleName('说明 文件.md')
  expect(screen.getByRole('dialog').querySelector('script, a')).toBeNull()
  expect(screen.queryByRole('button', { name: 'workbench.workspace_file_edit' })).toBeNull()
  expect(document.querySelector('[data-kcoder-startup-ready="true"]')).not.toBeNull()
  await waitFor(() => expect(f.acknowledge).toHaveBeenCalledTimes(2))
  expect(f.acknowledge.mock.calls[0]).toEqual(f.acknowledge.mock.calls[1])
  expect(f.acknowledge).toHaveBeenCalledWith({ id: 'local-file', deliveryId: 'local-delivery', status: 'opened' })
  expect(f.readLocal).toHaveBeenCalledExactlyOnceWith({ id: 'local-file', deliveryId: 'local-delivery' })
  expect(f.bind).not.toHaveBeenCalled()
  expect(execute).not.toHaveBeenCalled()
})

test('cancelling a Windows read suppresses a late error and acknowledges cancellation', async () => {
  const f = localFixture('C:\\Unregistered Folder\\pending.txt', new Uint8Array())
  let rejectRead: (error: Error) => void = () => {}
  f.readLocal.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRead = reject }))
  render(<ExternalFileOpenPreview />)

  fireEvent.click(await screen.findByTestId('external-file-loading-close'))
  rejectRead(new Error('external_file_unavailable'))
  await waitFor(() => expect(f.acknowledge).toHaveBeenCalledWith({
    id: 'local-file', deliveryId: 'local-delivery', status: 'cancelled',
  }))
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('a local binary file waits until the isolated document viewer accepts its bytes', async () => {
  const bytes = new Uint8Array([137, 80, 78, 71])
  const f = localFixture('C:\\Unregistered Folder\\截图.png', bytes)
  render(<ExternalFileOpenPreview />)

  const frame = await screen.findByTitle('截图.png') as HTMLIFrameElement
  expect(screen.queryByRole('button', { name: 'workbench.workspace_file_edit' })).toBeNull()
  const frameWindow = frame.contentWindow!
  const origin = window.location.origin
  const postMessage = vi.spyOn(frameWindow, 'postMessage')
  act(() => window.dispatchEvent(new MessageEvent('message', {
    source: frameWindow, origin, data: 'kcoder-external-document-ready',
  })))
  expect(postMessage).toHaveBeenCalledWith({
    type: 'kcoder-external-document-open',
    file: expect.objectContaining({ name: '截图.png', size: bytes.byteLength, type: 'image/png' }),
    language: 'zh-CN',
  }, origin)
  expect(f.acknowledge).not.toHaveBeenCalled()
  act(() => window.dispatchEvent(new MessageEvent('message', {
    source: frameWindow, origin, data: { type: 'kcoder-external-document-settled', ready: true },
  })))
  await waitFor(() => expect(f.acknowledge).toHaveBeenCalledWith({
    id: 'local-file', deliveryId: 'local-delivery', status: 'opened',
  }))
})

test('a desktop preview error is shown before the workbench starts', async () => {
  const f = localFixture('C:\\Unregistered Folder\\bad.txt', new Uint8Array([0xff]))
  render(<ExternalFileOpenPreview />)

  expect(await screen.findByRole('alert')).toHaveTextContent('workbench.external_file_invalid_utf8')
  await waitFor(() => expect(f.acknowledge).toHaveBeenCalledWith({
    id: 'local-file', deliveryId: 'local-delivery', status: 'rejected',
  }))
})

test('an editable local file waits for the opened receipt and keeps edits made during a save', async () => {
  const f = localFixture('C:\\Documents\\test.txt', new TextEncoder().encode('original'), true)
  let acknowledgeOpen: () => void = () => {}
  let finishSave: () => void = () => {}
  f.acknowledge.mockImplementationOnce(() => new Promise(resolve => {
    acknowledgeOpen = () => resolve({ status: 'opened' })
  }))
  f.save.mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve }))
  render(<ExternalFileOpenPreview />)

  const edit = await screen.findByRole('button', { name: 'workbench.workspace_file_edit' })
  expect(edit).toBeDisabled()
  expect(await screen.findByTestId('workspace-file-preview', {}, { timeout: 4000 })).toHaveTextContent('original')
  acknowledgeOpen()
  await waitFor(() => expect(edit).toBeEnabled())
  fireEvent.click(edit)
  const editor = screen.getByTestId('test-file-editor')
  const save = screen.getByRole('button', { name: 'workbench.workspace_file_save' })
  expect(save).toBeDisabled()
  fireEvent.change(editor, { target: { value: 'first draft' } })
  fireEvent.click(save)
  expect(f.save).toHaveBeenCalledExactlyOnceWith({
    id: 'local-file', deliveryId: 'local-delivery', content: 'first draft',
  })
  fireEvent.change(editor, { target: { value: 'newer draft' } })
  fireEvent.keyDown(editor, { key: 's', ctrlKey: true })
  expect(save).toBeDisabled()
  expect(f.save).toHaveBeenCalledTimes(1)
  finishSave()
  await waitFor(() => expect(save).toBeEnabled())
  expect(editor).toHaveValue('newer draft')
  fireEvent.click(save)
  await waitFor(() => expect(save).toBeDisabled())
  expect(f.save).toHaveBeenLastCalledWith({ id: 'local-file', deliveryId: 'local-delivery', content: 'newer draft' })
})

test.each([
  ['external_file_changed', 'workbench.external_file_save_conflict'],
  ['IPC acknowledgement lost', 'workbench.external_file_save_unknown'],
])('a blocked save (%s) retains the editable draft until the user confirms discard', async (error, message) => {
  const f = localFixture('C:\\Documents\\test.txt', new TextEncoder().encode('original'), true)
  f.save.mockRejectedValueOnce(new Error(error))
  render(<ExternalFileOpenPreview />)

  const edit = await screen.findByRole('button', { name: 'workbench.workspace_file_edit' })
  await waitFor(() => expect(edit).toBeEnabled())
  fireEvent.click(edit)
  const editor = screen.getByTestId('test-file-editor')
  fireEvent.change(editor, { target: { value: 'my draft' } })
  fireEvent.keyDown(editor, { key: 's', ctrlKey: true })

  expect(await screen.findByRole('alert')).toHaveTextContent(message)
  expect(editor).toHaveValue('my draft')
  fireEvent.keyDown(editor, { key: 's', ctrlKey: true })
  expect(f.save).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByTestId('external-file-preview-close'))
  const confirmation = screen.getByTestId('external-file-unsaved-dialog')
  expect(within(confirmation).getByRole('button', { name: 'workbench.workspace_file_save' })).toBeDisabled()
  fireEvent.click(screen.getByTestId('external-file-unsaved-dialog-close'))
  expect(editor).toHaveValue('my draft')
  expect(f.release).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId('external-file-preview-close'))
  fireEvent.click(screen.getByRole('button', { name: 'workbench.workspace_file_discard' }))
  expect(f.release).toHaveBeenCalledExactlyOnceWith({ id: 'local-file', deliveryId: 'local-delivery' })
})

test('the local reader accepts exactly 512 KiB of text and keeps the larger document limit', () => {
  const text = new Uint8Array(512 * 1024).fill(65)
  expect(localExternalFilePreview('C:\\files\\large.txt', text)).toMatchObject({
    kind: 'source', content: 'A'.repeat(text.byteLength),
  })
  const larger = new Uint8Array(text.byteLength + 1)
  expect(() => localExternalFilePreview('C:\\files\\large.txt', larger)).toThrow('external_file_too_large')
  expect(localExternalFilePreview('C:\\files\\large.pdf', larger)).toMatchObject({
    kind: 'document', size: larger.byteLength,
  })
})

test('the workspace reader accepts one 512 KiB text response and rejects an oversized claim', async () => {
  const content = 'A'.repeat(512 * 1024)
  const path = '/project/large.txt'
  const f = fixture(path, content)
  const request = { id: 'first', deliveryId: 'initial', path, localTargetIds: ['native-local'] }
  const located = await locateExternalFile(f.execute, request)

  expect(await readExternalFile(f.execute, request, located, () => true)).toMatchObject({ kind: 'source', content })
  expect(f.execute).toHaveBeenCalledTimes(2)
  f.execute.mockResolvedValueOnce({
    success: true, stderr: '', stdout: {
      root: '/project', rootIdentity: 'unix:1:5', revision: 'rev1', size: content.length + 1,
      offset: 0, eof: false, contentBase64: '',
    },
  })
  await expect(readExternalFile(f.execute, request, located, () => true)).rejects.toThrow('external_file_changed')
})

test('the workspace reader keeps 256 KiB binary chunks and assembles documents above 512 KiB', async () => {
  const path = '/project/large.pdf'
  const f = fixture(path, '')
  const request = { id: 'first', deliveryId: 'initial', path, localTargetIds: ['native-local'] }
  const located = await locateExternalFile(f.execute, request)
  const chunkBytes = 256 * 1024
  const size = 2 * chunkBytes + 1
  f.execute.mockImplementation(async (_device, command) => {
    const offset = Number(command.args?.[3])
    const length = Math.min(chunkBytes, size - offset)
    return {
      success: true, stderr: '', stdout: {
        root: '/project', rootIdentity: 'unix:1:5', revision: 'rev1', size, offset,
        eof: offset + length === size, contentBase64: btoa('A'.repeat(length)),
      },
    }
  })

  expect(await readExternalFile(f.execute, request, located, () => true)).toMatchObject({ kind: 'document', size })
  expect(f.execute.mock.calls.slice(1).map(([, command]) => command.args?.[3])).toEqual([
    '0', String(chunkBytes), String(2 * chunkBytes),
  ])
})

test('workspace HTML reads use revision-pinned chunks and preserve split UTF-8', async () => {
  const path = '/project/report.htm'
  const f = fixture(path, '')
  const request = { id: 'first', deliveryId: 'initial', path, localTargetIds: ['native-local'] }
  const located = await locateExternalFile(f.execute, request)
  const chunkBytes = 256 * 1024
  const source = 'x'.repeat(chunkBytes - 1) + '中文' + 'y'.repeat(chunkBytes) + '<p>end</p>'
  const bytes = Buffer.from(source)
  f.execute.mockImplementation(async (_device, command) => {
    const offset = Number(command.args?.[3])
    expect(command.args?.[2]).toBe('binary')
    expect(command.expected_revision).toBe(offset ? 'rev1' : undefined)
    return {
      success: true, stderr: '', stdout: {
        root: '/project', rootIdentity: 'unix:1:5', revision: 'rev1', size: bytes.length, offset,
        eof: offset + chunkBytes >= bytes.length, contentBase64: bytes.subarray(offset, offset + chunkBytes).toString('base64'),
      },
    }
  })
  const preview = await readExternalFile(f.execute, request, located, () => true)
  expect(preview.kind === 'source' && preview.content === source).toBe(true)
})

test('Windows HTML with only an image reads its PNG once and releases the document lease', async () => {
  const f = localFixture('C:\\demo\\index.html', new TextEncoder().encode('<img src="图片/a.PNG"><img src="./图片/a.PNG">'))
  const readLocalHtmlMedia = vi.fn(async () => new Uint8Array([1, 2, 3]))
  Object.assign(Reflect.get(window, 'kcoderDesktopHost'), { readLocalHtmlMedia })
  const view = render(<ExternalFileOpenPreview />)
  const frame = await screen.findByTestId('workspace-browser-document-frame')
  expect(frame.getAttribute('srcdoc')?.match(/data:image\/png;base64,AQID/g)).toHaveLength(2)
  expect(readLocalHtmlMedia).toHaveBeenCalledOnce()
  expect(readLocalHtmlMedia).toHaveBeenCalledWith({ id: 'local-file', deliveryId: 'local-delivery', source: '图片/a.PNG' })
  view.unmount()
  expect(f.release).toHaveBeenCalledOnce()
})

test('Windows HTML can play a related file without keeping an edit lease', async () => {
  const f = localFixture('C:\\demo\\index.html', new TextEncoder().encode('<audio controls src="samples/a.wav"></audio>'))
  const readLocalHtmlMedia = vi.fn(async () => new Uint8Array([1, 2, 3]))
  Object.assign(Reflect.get(window, 'kcoderDesktopHost'), { readLocalHtmlMedia })
  const view = render(<ExternalFileOpenPreview />)
  const frame = await screen.findByTestId('workspace-browser-document-frame')
  expect(frame.getAttribute('srcdoc')).toContain('data:audio/wav;base64,AQID')
  expect(readLocalHtmlMedia).toHaveBeenCalledWith({ id: 'local-file', deliveryId: 'local-delivery', source: 'samples/a.wav' })
  expect(f.save).not.toHaveBeenCalled()
  view.unmount()
  expect(f.release).toHaveBeenCalledOnce()
})
