import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import '@/i18n'
import { FileWorkspacePanel } from '../FileWorkspacePanel'

vi.mock('@/lib/local-terminal', () => ({
  isLocalTerminalAvailable: () => false,
  listLocalFileOpeners: async () => ({ applications: [], default_path: null }),
}))
vi.mock('../WorkspaceFileTree', () => ({
  WorkspaceFileTree: ({ onRefresh }: { onRefresh: () => void }) => (
    <button onClick={onRefresh}>Refresh files</button>
  ),
}))
vi.mock('../WorkspaceFilePreview', () => ({
  WorkspaceFilePreview: (props: {
    file: { content: string } | null
    editing: boolean
    editedContent: string
    onEditedContentChange: (value: string) => void
  }) =>
    props.editing ? (
      <textarea
        data-testid="race-editor"
        value={props.editedContent}
        onChange={event => props.onEditedContentChange(event.target.value)}
      />
    ) : (
      <div data-testid="race-preview">{props.file?.content}</div>
    ),
}))

function fixture() {
  let finish!: (value: unknown) => void
  const write = vi.fn(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const content = (name: string, text = `${name} original`, revision = 'old') => ({
    path: `/workspace/${name}`,
    name,
    content: text,
    editable: true,
    revision,
    truncated: false,
    size: text.length,
  })
  const api = {
    listWorkspaceEntries: vi.fn(async () => ({ path: '/workspace', entries: [] })),
    readWorkspaceTextFile: vi.fn(async (_device, path: string) => content(path.split('/').pop()!)),
    writeWorkspaceTextFile: write,
  }
  const props = {
    target: { deviceId: 'device', path: '/workspace', source: 'runtime' as const },
    workspaceFileApi: api as never,
    onAddCodeComment: vi.fn(),
  }
  return { props, api, write, content, finish: (value: unknown) => finish(value) }
}

async function openText() {
  const host = fixture()
  const view = render(<FileWorkspacePanel {...host.props} openFileRequest={{ id: 1, path: 'a.ts' }} />)
  await screen.findByText('a.ts original')
  return { ...host, view }
}

function editText(text: string) {
  fireEvent.click(screen.getByTestId('workspace-file-edit-button'))
  fireEvent.change(screen.getByTestId('race-editor'), { target: { value: text } })
}

async function openConflict() {
  const host = await openText()
  host.write.mockRejectedValueOnce(new Error('file changed on disk'))
  editText('Local edits')
  fireEvent.click(screen.getByTestId('workspace-file-save-button'))
  fireEvent.click(await screen.findByTestId('workspace-file-conflict-reload-button'))
  return host
}

test('Save As exports the live draft without submitting an original-file write or leaving edit mode', async () => {
  const write = vi.fn().mockResolvedValue(undefined)
  const close = vi.fn().mockResolvedValue(undefined)
  const picker = vi.fn(async () => ({createWritable: async () => ({write, close})}))
  vi.stubGlobal('showSaveFilePicker', picker)
  try {
    const host = await openText()
    editText('我的草稿')
    fireEvent.click(screen.getByTestId('preview-save-as'))
    await waitFor(() => expect(close).toHaveBeenCalledOnce())
    expect(picker).toHaveBeenCalledWith({suggestedName: 'a.ts'})
    const reader = new FileReader()
    reader.readAsText(write.mock.calls[0][0])
    await waitFor(() => expect(reader.result).toBe('我的草稿'))
    expect(host.write).not.toHaveBeenCalled()
    expect(screen.getByTestId('race-editor')).toHaveValue('我的草稿')
    expect(screen.getByTestId('workspace-file-save-button')).toBeEnabled()
  } finally {
    vi.unstubAllGlobals()
  }
})

test('copy and cancel preserve the conflicting draft and its original save revision', async () => {
  const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) }
  vi.stubGlobal('navigator', { clipboard })
  try {
    const host = await openConflict()
    expect(screen.getByTestId('workspace-file-conflict-dialog')).toHaveTextContent('a.ts')
    fireEvent.click(screen.getByTestId('workspace-file-conflict-copy'))
    await screen.findByText(/已复制|copied/i)
    expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith('Local edits')
    fireEvent.click(screen.getByTestId('workspace-file-conflict-cancel'))
    expect(screen.getByTestId('race-editor')).toHaveValue('Local edits')
    expect(host.api.readWorkspaceTextFile).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('workspace-file-save-button'))
    expect(host.write).toHaveBeenLastCalledWith('device', '/workspace/a.ts', 'Local edits', 'old', '/workspace')
  } finally {
    vi.unstubAllGlobals()
  }
})

test('conflict reload only releases the draft after a successful confirmed read', async () => {
  const host = await openConflict()
  host.api.readWorkspaceTextFile.mockRejectedValueOnce(new Error('read failed'))
  fireEvent.click(screen.getByTestId('workspace-file-conflict-confirm'))
  await screen.findByText('read failed')
  expect(screen.getByTestId('race-editor')).toHaveValue('Local edits')
  host.api.readWorkspaceTextFile.mockResolvedValueOnce(host.content('a.ts', 'External edits', 'external'))
  fireEvent.click(screen.getByTestId('workspace-file-conflict-confirm'))
  await screen.findByText('External edits')
  expect(screen.queryByTestId('workspace-file-save-error')).not.toBeInTheDocument()
  editText('Merged')
  fireEvent.click(screen.getByTestId('workspace-file-save-button'))
  expect(host.write).toHaveBeenLastCalledWith('device', '/workspace/a.ts', 'Merged', 'external', '/workspace')
})

test('cancel while rereading keeps the local conflict and ignores the late result', async () => {
  const host = await openConflict()
  let finish!: (file: ReturnType<typeof host.content>) => void
  host.api.readWorkspaceTextFile.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  fireEvent.click(screen.getByTestId('workspace-file-conflict-confirm'))
  fireEvent.click(screen.getByTestId('workspace-file-conflict-confirm'))
  expect(host.api.readWorkspaceTextFile).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByTestId('workspace-file-conflict-cancel'))
  await act(async () => finish(host.content('a.ts', 'External edits', 'external')))
  expect(screen.getByTestId('race-editor')).toHaveValue('Local edits')
  expect(screen.getByTestId('workspace-file-conflict-reload-button')).toBeVisible()
})

test('refresh updates the tree and the clean visible file with one read each', async () => {
  const host = await openText()
  host.api.listWorkspaceEntries.mockClear()
  host.api.readWorkspaceTextFile.mockClear().mockResolvedValueOnce(host.content('a.ts', '703', 'external'))
  fireEvent.click(screen.getByText('Refresh files'))
  await screen.findByText('703')
  expect(host.api.listWorkspaceEntries).toHaveBeenCalledExactlyOnceWith('device', '/workspace', '/workspace')
  expect(host.api.readWorkspaceTextFile).toHaveBeenCalledExactlyOnceWith('device', '/workspace/a.ts', '/workspace')
  editText('704')
  fireEvent.click(screen.getByTestId('workspace-file-save-button'))
  expect(host.write).toHaveBeenLastCalledWith('device', '/workspace/a.ts', '704', 'external', '/workspace')
})

test('refresh while dirty or saving only refreshes the directory and leaves edits intact', async () => {
  const host = await openText()
  host.api.listWorkspaceEntries.mockClear()
  editText('Local edits')
  fireEvent.click(screen.getByText('Refresh files'))
  expect(screen.queryByTestId('workspace-file-unsaved-dialog')).not.toBeInTheDocument()
  fireEvent.click(screen.getByTestId('workspace-file-save-button'))
  fireEvent.click(screen.getByText('Refresh files'))
  expect(host.api.listWorkspaceEntries).toHaveBeenCalledTimes(2)
  expect(host.api.readWorkspaceTextFile).toHaveBeenCalledTimes(1)
  await act(async () => host.finish(host.content('a.ts', 'Local edits', 'saved')))
  expect(screen.getByTestId('race-preview')).toHaveTextContent('Local edits')
})

test.each(['edit', 'navigate', 'refresh'])('late refresh cannot undo a newer %s', async action => {
  const host = await openText()
  let finish!: (file: ReturnType<typeof host.content>) => void
  host.api.readWorkspaceTextFile.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  fireEvent.click(screen.getByText('Refresh files'))
  expect(host.api.readWorkspaceTextFile).toHaveBeenCalledTimes(2)
  expect(screen.getByTestId('race-preview')).toHaveTextContent('a.ts original')
  if (action === 'edit') {
    editText('New draft')
  } else if (action === 'navigate') {
    host.view.rerender(<FileWorkspacePanel {...host.props} openFileRequest={{ id: 2, path: 'b.ts' }} />)
    await screen.findByText('b.ts original')
  } else {
    host.api.readWorkspaceTextFile.mockResolvedValueOnce(host.content('a.ts', 'Fresh', 'newer'))
    fireEvent.click(screen.getByText('Refresh files'))
    await screen.findByText('Fresh')
  }
  await act(async () => finish(host.content('a.ts', 'Stale', 'obsolete')))
  if (action === 'edit') {
    expect(screen.getByTestId('race-editor')).toHaveValue('New draft')
    fireEvent.click(screen.getByTestId('workspace-file-save-button'))
    expect(host.write).toHaveBeenLastCalledWith('device', '/workspace/a.ts', 'New draft', 'old', '/workspace')
  } else {
    expect(screen.getByTestId('race-preview')).toHaveTextContent(action === 'navigate' ? 'b.ts original' : 'Fresh')
  }
})

test('saving an earlier draft retains text entered during the pending disk write', async () => {
  const host = fixture()
  render(<FileWorkspacePanel {...host.props} openFileRequest={{ id: 1, path: 'a.ts' }} />)
  await screen.findByText('a.ts original')
  fireEvent.click(screen.getByTestId('workspace-file-edit-button'))
  fireEvent.change(screen.getByTestId('race-editor'), { target: { value: 'submitted draft' } })
  fireEvent.click(screen.getByTestId('workspace-file-save-button'))
  fireEvent.change(screen.getByTestId('race-editor'), { target: { value: 'newer unsaved draft' } })
  await act(async () => host.finish(host.content('a.ts', 'submitted draft', 'saved')))
  expect(screen.getByTestId('race-editor')).toHaveValue('newer unsaved draft')
  expect(screen.getByTestId('workspace-file-save-button')).toBeEnabled()
  expect(host.write).toHaveBeenCalledWith('device', '/workspace/a.ts', 'submitted draft', 'old', '/workspace')
})

test('discard-navigation during a pending save cannot replace the next file preview', async () => {
  const host = fixture()
  const view = render(
    <FileWorkspacePanel {...host.props} openFileRequest={{ id: 1, path: 'a.ts' }} />
  )
  await screen.findByText('a.ts original')
  fireEvent.click(screen.getByTestId('workspace-file-edit-button'))
  fireEvent.change(screen.getByTestId('race-editor'), { target: { value: 'saved A' } })
  fireEvent.click(screen.getByTestId('workspace-file-save-button'))
  view.rerender(<FileWorkspacePanel {...host.props} openFileRequest={{ id: 2, path: 'b.ts' }} />)
  await screen.findByTestId('workspace-file-unsaved-discard')
  fireEvent.click(screen.getByTestId('workspace-file-unsaved-discard'))
  await screen.findByText('b.ts original')
  await act(async () => host.finish(host.content('a.ts', 'saved A', 'saved')))
  await waitFor(() => expect(screen.getByTestId('race-preview')).toHaveTextContent('b.ts original'))
  fireEvent.click(screen.getByTestId('workspace-file-edit-button'))
  expect(screen.getByTestId('race-editor')).toHaveValue('b.ts original')
})

test.each([false, true])(
  'model-independent: late path-kind lookup preserves later selection; edited=%s',
  async edited => {
    let finish!: (value: unknown) => void
    const list = vi
      .fn()
      .mockResolvedValueOnce({ path: '/workspace', entries: [] })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finish = resolve
          })
      )
      .mockResolvedValue({ path: '/workspace', entries: [] })
    const props = {
      target: { deviceId: 'device', path: '/workspace', source: 'runtime' as const },
      workspaceFileApi: {
        listWorkspaceEntries: list,
        readWorkspaceTextFile: vi.fn(async (_device, path: string) => ({
          path,
          name: path.split('/').pop(),
          content: path + ' original',
          editable: true,
          revision: 'old',
          truncated: false,
          size: 10,
        })),
        writeWorkspaceTextFile: vi.fn(),
      } as never,
      onAddCodeComment: vi.fn(),
    }
    const view = render(<FileWorkspacePanel {...props} openFileRequest={{ id: 1, path: 'a.ts' }} />)
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    view.rerender(<FileWorkspacePanel {...props} openFileRequest={{ id: 2, path: 'b.ts' }} />)
    await screen.findByText('/workspace/b.ts original')
    if (edited) {
      fireEvent.click(screen.getByTestId('workspace-file-edit-button'))
      fireEvent.change(screen.getByTestId('race-editor'), {
        target: { value: 'new unsaved B draft' },
      })
    }
    await act(async () => finish({ path: '/workspace', entries: [] }))
    expect(screen.getByTestId('workspace-file-path')).toHaveTextContent('/workspace/b.ts')
    if (edited) expect(screen.getByTestId('race-editor')).toHaveValue('new unsaved B draft')
  }
)

test('model-independent: the first keystroke does not replay the existing open request as a navigation', async () => {
  render(
    <FileWorkspacePanel
      target={{ deviceId: 'device', path: '/workspace', source: 'runtime' }}
      workspaceFileApi={
        {
          listWorkspaceEntries: vi.fn(async () => ({ path: '/workspace', entries: [] })),
          readWorkspaceTextFile: vi.fn(async () => ({
            path: '/workspace/a.ts',
            name: 'a.ts',
            content: 'original',
            editable: true,
            revision: 'old',
            truncated: false,
            size: 8,
          })),
          writeWorkspaceTextFile: vi.fn(),
        } as never
      }
      onAddCodeComment={vi.fn()}
      openFileRequest={{ id: 1, path: 'a.ts' }}
    />
  )
  await screen.findByText('original')
  fireEvent.click(screen.getByTestId('workspace-file-edit-button'))
  fireEvent.change(screen.getByTestId('race-editor'), { target: { value: 'first edited draft' } })
  await act(async () => {
    await Promise.resolve()
  })
  expect(screen.queryByTestId('workspace-file-unsaved-dialog')).not.toBeInTheDocument()
})

test.each(['file', 'directory', 'failure'] as const)(
  'late %s type lookup cannot replace a newer edited file',
  async kind => {
    const host = fixture()
    let finish!: (value: unknown) => void
    let fail!: (error: Error) => void
    host.props.workspaceFileApi = {
      ...(host.props.workspaceFileApi as object),
      listWorkspaceEntries: vi
        .fn()
        .mockResolvedValueOnce({ path: '/workspace', entries: [] })
        .mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              finish = resolve
              fail = reject
            })
        )
        .mockResolvedValue({ path: '/workspace', entries: [] }),
    } as never
    const view = render(
      <FileWorkspacePanel {...host.props} openFileRequest={{ id: 1, path: 'a.ts' }} />
    )
    await act(async () => {
      await Promise.resolve()
    })
    view.rerender(<FileWorkspacePanel {...host.props} openFileRequest={{ id: 2, path: 'b.ts' }} />)
    await screen.findByText('b.ts original')
    fireEvent.click(screen.getByTestId('workspace-file-edit-button'))
    fireEvent.change(screen.getByTestId('race-editor'), { target: { value: 'B draft' } })
    await act(async () =>
      kind === 'failure'
        ? fail(new Error('lookup failed'))
        : finish({
            path: '/workspace',
            entries:
              kind === 'directory'
                ? [{ path: '/workspace/a.ts', name: 'a.ts', isDirectory: true }]
                : [],
          })
    )
    expect(screen.getByTestId('workspace-file-path')).toHaveTextContent('/workspace/b.ts')
    expect(screen.getByTestId('race-editor')).toHaveValue('B draft')
  }
)

test.each(['target', 'unmount'] as const)(
  'a pending type lookup is cancelled on %s',
  async boundary => {
    const host = fixture()
    let finish!: (value: unknown) => void
    const read = vi.fn(async (_device, path: string) => host.content(path.split('/').pop()!))
    const list = vi
      .fn()
      .mockResolvedValueOnce({ path: '/workspace', entries: [] })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finish = resolve
          })
      )
      .mockResolvedValue({ path: '/other', entries: [] })
    host.props.workspaceFileApi = {
      listWorkspaceEntries: list,
      readWorkspaceTextFile: read,
      writeWorkspaceTextFile: host.write,
    } as never
    const view = render(
      <FileWorkspacePanel {...host.props} openFileRequest={{ id: 1, path: 'a.ts' }} />
    )
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    if (boundary === 'target')
      view.rerender(
        <FileWorkspacePanel
          {...host.props}
          target={{ deviceId: 'other-device', path: '/other', source: 'runtime' }}
        />
      )
    else view.unmount()
    await act(async () => finish({ path: '/workspace', entries: [] }))
    expect(read).not.toHaveBeenCalled()
  }
)

test('new request IDs retain cancel and save guards without replaying cancelled navigation', async () => {
  const host = fixture()
  const view = render(
    <FileWorkspacePanel {...host.props} openFileRequest={{ id: 1, path: 'a.ts' }} />
  )
  await screen.findByText('a.ts original')
  fireEvent.click(screen.getByTestId('workspace-file-edit-button'))
  fireEvent.change(screen.getByTestId('race-editor'), { target: { value: 'A draft' } })
  view.rerender(<FileWorkspacePanel {...host.props} openFileRequest={{ id: 2, path: 'b.ts' }} />)
  fireEvent.click(await screen.findByTestId('workspace-file-unsaved-cancel'))
  fireEvent.change(screen.getByTestId('race-editor'), { target: { value: 'A final draft' } })
  await act(async () => {
    await Promise.resolve()
  })
  expect(screen.queryByTestId('workspace-file-unsaved-dialog')).not.toBeInTheDocument()
  view.rerender(<FileWorkspacePanel {...host.props} openFileRequest={{ id: 3, path: 'b.ts' }} />)
  fireEvent.click(await screen.findByTestId('workspace-file-unsaved-save'))
  await act(async () => host.finish(host.content('a.ts', 'A final draft', 'saved')))
  await screen.findByText('b.ts original')
  expect(host.write).toHaveBeenCalledWith('device', '/workspace/a.ts', 'A final draft', 'old', '/workspace')
})

test('cancelling navigation during its pending save keeps the edited file selected', async () => {
  const host = fixture()
  const view = render(
    <FileWorkspacePanel {...host.props} openFileRequest={{ id: 1, path: 'a.ts' }} />
  )
  await screen.findByText('a.ts original')
  fireEvent.click(screen.getByTestId('workspace-file-edit-button'))
  fireEvent.change(screen.getByTestId('race-editor'), { target: { value: 'saved A draft' } })
  view.rerender(<FileWorkspacePanel {...host.props} openFileRequest={{ id: 2, path: 'b.ts' }} />)
  fireEvent.click(await screen.findByTestId('workspace-file-unsaved-save'))
  fireEvent.click(screen.getByTestId('workspace-file-unsaved-cancel'))
  await act(async () => host.finish(host.content('a.ts', 'saved A draft', 'saved')))
  expect(screen.getByTestId('workspace-file-path')).toHaveTextContent('/workspace/a.ts')
  expect(screen.getByTestId('race-preview')).toHaveTextContent('saved A draft')
})

test('save as preserves the original non-UTF-8 bytes when the preview is unedited', async () => {
  const {api, props, content}=fixture()
  const original={...content('a.txt','��'),size:2}
  api.readWorkspaceTextFile.mockResolvedValue(original)
  const read = vi.fn(async()=>({...original,offset:0,contentBase64:btoa('\xc3\xfc'),eof:true}))
  Object.assign(api,{readWorkspaceFileChunk:read})
  const write=vi.fn<(file: Blob) => Promise<void>>().mockResolvedValue(undefined)
  const close=vi.fn()
  vi.stubGlobal('showSaveFilePicker', async()=>({createWritable:async()=>({write,close})}))
  try{
    render(<FileWorkspacePanel {...props} openFileRequest={{id:1,path:'a.txt'}}/>)
    await screen.findByText('��')
    fireEvent.click(screen.getByTestId('preview-save-as'))
    await waitFor(()=>expect(close).toHaveBeenCalledOnce())
    expect(read).toHaveBeenCalledOnce()
    const value=await new Promise<string>((resolve,reject)=>{
      const reader=new FileReader()
      reader.onload=()=>resolve(String(reader.result))
      reader.onerror=reject
      reader.readAsDataURL(write.mock.calls[0][0])
    })
    expect(value.split(',')[1]).toBe(btoa('\xc3\xfc'))
  }finally{vi.unstubAllGlobals()}
})
