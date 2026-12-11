import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { knowledgeApi, type WikiPageConflict } from '@/kcoder/knowledgeApi'
import { WikiConflicts } from './WikiConflicts'

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      `${key}${values ? ` ${JSON.stringify(values)}` : ''}`,
  }),
}))
vi.mock('@/kcoder/knowledgeApi', () => ({
  knowledgeApi: { conflicts: vi.fn(), decideConflict: vi.fn() },
}))

const conflict: WikiPageConflict = {
  conflictId: 'c1',
  pageId: 'page',
  revisionId: 'rev-1',
  jobId: 'job',
  conflictType: 'fact',
  severity: 'high',
  anchor: 'It is unclear whether export requires sign-in.',
  description: 'The guide allows anonymous export; the policy requires sign-in.',
  firstLine: 4,
  lastLine: 4,
  status: 'open',
  createdAtMs: 1,
}

function renderPanel(overrides: Partial<Parameters<typeof WikiConflicts>[0]> = {}) {
  const props = {
    serverId: 'target',
    libraryId: 'wiki',
    pageId: 'page',
    expectedRevision: 'rev-1',
    isCurrent: () => true,
    canDecide: true,
    onDecided: vi.fn(),
    onPageChanged: vi.fn(),
    ...overrides,
  }
  const view = render(<WikiConflicts {...props} />)
  return { props, view }
}

// Model-independent decision flow; fixture conflicts do not prove detection quality.
describe('Wiki source conflicts', () => {
  afterEach(() => vi.clearAllMocks())

  test('shows open conflicts of the displayed revision with both claims context', async () => {
    vi.mocked(knowledgeApi.conflicts).mockResolvedValue({
      items: [
        conflict,
        { ...conflict, conflictId: 'old', revisionId: 'rev-0' },
        { ...conflict, conflictId: 'stale', status: 'stale' },
      ],
    })
    renderPanel()
    const row = await screen.findByTestId('wiki-conflict-c1')
    expect(row).toHaveAttribute('data-severity', 'high')
    expect(row).toHaveTextContent('conflicts.type.fact')
    expect(row).toHaveTextContent('conflicts.severity.high')
    expect(row).toHaveTextContent(conflict.anchor)
    expect(row).toHaveTextContent(conflict.description)
    expect(screen.queryByTestId('wiki-conflict-old')).toBeNull()
    expect(screen.queryByTestId('wiki-conflict-stale')).toBeNull()
    expect(knowledgeApi.conflicts).toHaveBeenCalledWith('target', 'wiki', { pageId: 'page' })
  })

  test('pages without conflicts and older targets render nothing', async () => {
    vi.mocked(knowledgeApi.conflicts).mockResolvedValue({ supported: false, items: [] })
    const { view } = renderPanel()
    await waitFor(() => expect(knowledgeApi.conflicts).toHaveBeenCalled())
    expect(view.container).toBeEmptyDOMElement()
  })

  test('resolve sends the displayed revision with a stable request key', async () => {
    vi.mocked(knowledgeApi.conflicts).mockResolvedValue({ items: [conflict] })
    vi.mocked(knowledgeApi.decideConflict).mockResolvedValue({
      ...conflict,
      status: 'resolved',
    })
    const { props } = renderPanel()
    fireEvent.click(await screen.findByTestId('wiki-conflict-resolve-c1'))
    await waitFor(() => expect(props.onDecided).toHaveBeenCalled())
    const [, , target, revision, decision, key] = vi.mocked(knowledgeApi.decideConflict).mock
      .calls[0]
    expect(target).toBe(conflict)
    expect(revision).toBe('rev-1')
    expect(decision).toBe('resolve')
    expect(key).toMatch(/^conflict:resolve:/)
    expect(screen.queryByTestId('wiki-conflict-c1')).toBeNull()
    expect(screen.getByTestId('wiki-conflicts-notice')).toHaveTextContent('conflicts.resolved')
  })

  test('a changed page reloads and explains instead of retrying', async () => {
    vi.mocked(knowledgeApi.conflicts).mockResolvedValue({ items: [conflict] })
    vi.mocked(knowledgeApi.decideConflict).mockRejectedValue(
      new Error('Wiki page changed; reload it before deciding this conflict')
    )
    const { props } = renderPanel()
    fireEvent.click(await screen.findByTestId('wiki-conflict-dismiss-c1'))
    await waitFor(() => expect(props.onPageChanged).toHaveBeenCalledTimes(1))
    expect(knowledgeApi.decideConflict).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('wiki-conflicts-notice')).toHaveTextContent('conflicts.pageChanged')
  })

  test('decisions are disabled without organization permission', async () => {
    vi.mocked(knowledgeApi.conflicts).mockResolvedValue({ items: [conflict] })
    renderPanel({ canDecide: false })
    expect(await screen.findByTestId('wiki-conflict-resolve-c1')).toBeDisabled()
    expect(screen.getByTestId('wiki-conflict-dismiss-c1')).toBeDisabled()
  })
})
