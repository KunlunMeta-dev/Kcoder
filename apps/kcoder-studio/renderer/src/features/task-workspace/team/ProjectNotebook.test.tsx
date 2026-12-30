import { beforeEach, afterEach, test, expect, vi } from 'vitest'
import { act, render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { notifyAccountContextChange } from '@/kcoder/accountContextEvents'
import type {
  TeamGraph,
  TeamNotebookChange,
  TeamNotebookPage,
} from '@/kcoder/gateway/runtime/teamWork'
import hub from '@/i18n/locales/en/knowledgeHub.json'
import { taskWorkspaceResources } from '../locales'
import { ProjectNotebook } from './ProjectNotebook'

const request = vi.hoisted(() => vi.fn())
vi.mock('@/host/localExecutor', () => ({ requestLocalExecutor: request }))
vi.mock('@/kcoder/knowledgeApi', () => ({
  knowledgeApi: {
    libraries: async () => ({
      items: [
        { id: 'wiki1', name: 'Engineering' },
        { id: 'private', name: 'Archived', archived: true },
      ],
    }),
  },
}))
vi.mock('@/kcoder/knowledgeHubApi', () => ({
  knowledgeServerSessionApi: { status: async () => ({ supported: true }) },
  knowledgeHubApi: {
    listConnections: async () => ({
      connections: [
        {
          state: 'active',
          displayName: 'Test',
          connectionId: 'kb',
          activeWorkspaceId: 'ws',
          workspaces: [{ id: 'ws', name: 'team' }],
        },
      ],
    }),
    listKbs: async () => ({
      connectionId: 'kb',
      workspaceId: 'ws',
      items: [
        { id: 'visible', name: 'Handbook', access: { canRead: true } },
        { id: 'restricted', name: 'Private', access: { canRead: false } },
      ],
    }),
  },
}))
const root = {
  deviceId: 'note-target',
  workspacePath: '/project',
  threadId: 'root',
  workId: 'team-project-test',
}
const graph: TeamGraph = {
  ...root,
  graphId: 'test',
  graphRevision: 3,
  title: 'Project',
  nodes: [],
  attempts: [],
  state: 'draft',
}
const initial: TeamNotebookPage = {
  graphId: graph.graphId,
  graphRevision: 3,
  revision: 0,
  notes: [],
  sources: {
    memberRead: true,
    memberWrite: true,
    published: false,
    serverScopes: [],
    wikiLibraries: [],
  },
}
type Params = {
  method: string
  body: { requestId?: string; change?: TeamNotebookChange; revision?: number }
}

beforeEach(() => {
  request.mockReset()
  request.mockResolvedValue({ notebook: initial })
})
afterEach(() => cleanup())
async function setup(enabled = true) {
  const i18n = createInstance()
  await i18n.init({
    lng: 'en',
    resources: { en: { taskWorkspace: taskWorkspaceResources.en, knowledgeHub: hub } },
  })
  const mounted = render(
    <I18nextProvider i18n={i18n}>
      <ProjectNotebook enabled={enabled} root={root} graph={graph} isCurrent={() => true} active>
        <p>Existing reports</p>
      </ProjectNotebook>
    </I18nextProvider>
  )
  if (enabled) await waitFor(() => expect(screen.getByTestId('team-note-add')).not.toBeDisabled())
  return mounted
}

test('older targets retain their existing report view and send no notebook request', async () => {
  await setup(false)
  expect(screen.getByText('Existing reports')).toBeInTheDocument()
  expect(request).not.toHaveBeenCalled()
})

test('reconciles the original mutation after a lost response, then clears notes on account change', async () => {
  const seen: Params[] = []
  request.mockImplementation(async (_command, params: Params) => {
    if (!params.body.change) return { notebook: initial }
    seen.push(params)
    if (seen.length === 1) throw Error('lost response')
    return {
      notebook: {
        ...initial,
        revision: 1,
        requestId: params.body.requestId,
        notes: [
          {
            id: params.body.requestId,
            title: 'Owner brief',
            body: 'Test reference',
            createdAtMs: 10,
            kind: 'material',
          },
        ],
      },
    }
  })
  await setup()
  fireEvent.click(screen.getByTestId('team-note-add'))
  fireEvent.change(screen.getByTestId('team-note-title'), { target: { value: 'Owner brief' } })
  fireEvent.change(screen.getByTestId('team-note-body'), { target: { value: 'Test reference' } })
  fireEvent.click(screen.getByTestId('team-note-save'))
  fireEvent.click(await screen.findByText('Check result'))
  await screen.findByText('Owner brief')
  expect(seen).toHaveLength(2)
  expect(seen[0].body.requestId).toBeTruthy()
  expect(seen[1]).toEqual(seen[0])
  expect(screen.getAllByTestId('team-note')).toHaveLength(1)
  act(() => notifyAccountContextChange(root.deviceId))
  expect(screen.queryByText('Owner brief')).toBeNull()
})

test('imports a UTF-8 file without writing until confirmation and ignores oversized input', async () => {
  const { container } = await setup()
  fireEvent.click(screen.getByTestId('team-note-add'))
  const input = container.querySelector('input[type=file]')!
  const file = (size: number) => ({
    size,
    name: '接口.md',
    arrayBuffer: async () => new TextEncoder().encode('v7 文本').buffer,
  })
  fireEvent.change(input, { target: { files: [file(32769)] } })
  await screen.findByRole('alert')
  expect(screen.getByTestId('team-note-save')).toBeDisabled()
  fireEvent.change(input, { target: { files: [file(20)] } })
  await waitFor(() => expect(screen.getByTestId('team-note-body')).toHaveValue('v7 文本'))
  expect(screen.getByTestId('team-note-title')).toHaveValue('接口.md')
  expect(request.mock.calls.every(call => call[1].method === 'team/notebook/read')).toBe(true)
})

test('sends only selected source identifiers and member permissions to the project owner', async () => {
  await setup()
  fireEvent.click(screen.getByText('Sharing'))
  fireEvent.click(await screen.findByText('Engineering'))
  expect(screen.queryByText('Archived')).toBeNull()
  fireEvent.click(screen.getByText('Members can contribute'))
  fireEvent.click(await screen.findByText(/Server knowledge bases/))
  const option = await screen.findByTestId('knowledge-server-kb-option-visible')
  expect(screen.getByTestId('knowledge-server-kb-option-restricted')).toBeDisabled()
  fireEvent.click(option)
  fireEvent.click(screen.getByTestId('knowledge-server-selector-save'))
  fireEvent.click(screen.getByText('Save settings'))
  await waitFor(() =>
    expect(request.mock.calls.at(-1)?.[1].body.change).toEqual({
      action: 'configure',
      sources: {
        memberRead: true,
        memberWrite: false,
        published: false,
        wikiLibraries: ['wiki1'],
        serverScopes: [{ connectionId: 'kb', workspaceId: 'ws', kbIds: ['visible'] }],
      },
    })
  )
})
