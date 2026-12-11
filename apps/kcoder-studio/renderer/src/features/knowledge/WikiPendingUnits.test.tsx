import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { notifyAccountContextChange } from '@/kcoder/accountContextEvents'
import { knowledgeApi, type WikiJob, type WikiPendingUnit } from '@/kcoder/knowledgeApi'
import { WikiPendingUnits } from './WikiPendingUnits'

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      `${key}${values ? ` ${JSON.stringify(values)}` : ''}`,
    i18n: { language: 'zh-CN' },
  }),
}))
vi.mock('@/kcoder/knowledgeApi', () => ({
  knowledgeApi: { pendingUnits: vi.fn(), organizePending: vi.fn(), sources: vi.fn() },
}))

const unit = (pendingId: string, overrides: Partial<WikiPendingUnit> = {}): WikiPendingUnit => ({
  pendingId,
  jobId: 'job',
  sourceId: 'source',
  sourceRevision: 'rev',
  unitId: `unit-${pendingId}`,
  chunkIds: ['c1'],
  firstLine: 10,
  lastLine: 20,
  reasonCode: 'wiki_organization_unit_unplaced',
  status: 'open',
  createdAtMs: 1,
  ...overrides,
})

const wikiSource = (sourceId: string, revisionId = 'rev') => ({
  sourceId,
  revisionId,
  title: sourceId,
  bodyHash: 'h',
})

const wikiJob = (id: string, sourceId = 'source'): WikiJob => ({
  id,
  sourceId,
  status: 'queued',
  afterChunk: 0,
})

function renderUnits(overrides: Partial<Parameters<typeof WikiPendingUnits>[0]> = {}) {
  const props = {
    serverId: 'target',
    libraryId: 'wiki',
    isCurrent: () => true,
    sources: [{ sourceId: 'source', revisionId: 'rev', title: 'Manual', bodyHash: 'h' }],
    canOrganize: true,
    refreshSignal: 0,
    onSupportChange: vi.fn(),
    onJobStarted: vi.fn(),
    onShowJob: vi.fn(),
    ...overrides,
  }
  const view = render(<WikiPendingUnits {...props} />)
  return { props, ...view }
}

// UI/RPC orchestration only; fixtures do not prove organization quality.
describe('Wiki pending units', () => {
  afterEach(() => vi.resetAllMocks())

  test('older targets render nothing and report no support', async () => {
    vi.mocked(knowledgeApi.pendingUnits).mockResolvedValue({
      supported: false,
      items: [],
      nextAfterId: null,
    })
    const { props, container } = renderUnits()
    await waitFor(() => expect(props.onSupportChange).toHaveBeenCalledWith(false))
    expect(container).toBeEmptyDOMElement()
    expect(knowledgeApi.organizePending).not.toHaveBeenCalled()
  })

  test('organizes only after an explicit selection and never auto-retries', async () => {
    vi.mocked(knowledgeApi.pendingUnits).mockResolvedValue({
      items: [
        unit('p1'),
        unit('p2'),
        unit('other', { sourceId: 'other-source', sourceRevision: 'r2' }),
        unit('old', { sourceRevision: 'stale' }),
      ],
      nextAfterId: null,
    })
    vi.mocked(knowledgeApi.organizePending).mockRejectedValueOnce(new Error('connection lost'))
    const { props } = renderUnits()
    expect(await screen.findByTestId('wiki-pending-units')).toHaveTextContent(
      'wiki_organization_unit_unplaced'
    )
    await waitFor(() => expect(props.onSupportChange).toHaveBeenCalledWith(true))
    expect(knowledgeApi.organizePending).not.toHaveBeenCalled()
    expect(screen.getByTestId('wiki-pending-organize')).toBeDisabled()
    // A unit of an older source revision cannot be organized.
    expect(screen.getByTestId('wiki-pending-old-select')).toBeDisabled()
    expect(screen.getByTestId('wiki-pending-old')).toHaveTextContent('pendingUnits.sourceChanged')
    fireEvent.click(screen.getByTestId('wiki-pending-p1-select'))
    // One request covers one source revision.
    expect(screen.getByTestId('wiki-pending-other-select')).toBeDisabled()
    fireEvent.click(screen.getByTestId('wiki-pending-p2-select'))
    fireEvent.click(screen.getByTestId('wiki-pending-organize'))
    expect(await screen.findByText(/connection lost/)).toBeInTheDocument()
    expect(knowledgeApi.organizePending).toHaveBeenCalledTimes(1)
    const first = vi.mocked(knowledgeApi.organizePending).mock.calls[0]
    expect(first.slice(0, 3)).toEqual(['target', 'wiki', ['p1', 'p2']])
    expect(first[4]).toBe('zh-CN')
    vi.mocked(knowledgeApi.organizePending).mockResolvedValueOnce({
      id: 'job-2',
      sourceId: 'source',
      status: 'queued',
      afterChunk: 0,
    })
    vi.mocked(knowledgeApi.pendingUnits).mockResolvedValue({
      items: [unit('p1', { status: 'organizing', organizeJobId: 'job-2' })],
      nextAfterId: null,
    })
    fireEvent.click(screen.getByTestId('wiki-pending-organize'))
    await waitFor(() => expect(props.onJobStarted).toHaveBeenCalled())
    // The explicit retry of the identical selection reuses its request key.
    expect(vi.mocked(knowledgeApi.organizePending).mock.calls[1][3]).toBe(first[3])
    expect(await screen.findByTestId('wiki-pending-p1')).toHaveAttribute('data-state', 'organizing')
    fireEvent.click(screen.getByTestId('wiki-pending-p1-job'))
    expect(props.onShowJob).toHaveBeenCalledWith('job-2')
    fireEvent.click(screen.getByTestId('wiki-pending-show-job'))
    expect(props.onShowJob).toHaveBeenLastCalledWith('job-2')
  })

  test('handled units are listed only on request', async () => {
    vi.mocked(knowledgeApi.pendingUnits).mockResolvedValue({
      items: [unit('p1')],
      nextAfterId: null,
    })
    renderUnits()
    fireEvent.click(await screen.findByTestId('wiki-pending-include-closed'))
    await waitFor(() =>
      expect(knowledgeApi.pendingUnits).toHaveBeenLastCalledWith('target', 'wiki', {
        includeClosed: true,
        afterId: undefined,
      })
    )
  })

  test('one click organizes all pages in revision-scoped groups of at most 64', async () => {
    const sameSource = Array.from({ length: 65 }, (_, index) =>
      unit(`part-${index}`, { firstLine: index + 1, lastLine: index + 1 })
    )
    vi.mocked(knowledgeApi.pendingUnits).mockImplementation(async (_target, _library, filter) =>
      filter?.afterId === 'page-2'
        ? {
            items: [
              ...sameSource.slice(1),
              unit('another', { sourceId: 'source-2', sourceRevision: 'rev-2' }),
              unit('old', { sourceId: 'source-2', sourceRevision: 'old' }),
              unit('removed', { sourceId: 'source-3' }),
              unit('handled', { status: 'resolved' }),
              unit('active', { status: 'organizing' }),
            ],
            nextAfterId: null,
          }
        : { items: [sameSource[0]], nextAfterId: 'page-2' }
    )
    vi.mocked(knowledgeApi.sources)
      .mockResolvedValueOnce({ items: [wikiSource('source')], nextAfterId: 'next-source' })
      .mockResolvedValueOnce({ items: [wikiSource('source-2', 'rev-2')] })
    vi.mocked(knowledgeApi.organizePending)
      .mockResolvedValueOnce(wikiJob('job-1'))
      .mockResolvedValueOnce(wikiJob('job-2'))
      .mockResolvedValueOnce(wikiJob('job-3', 'source-2'))
    const { props } = renderUnits()

    const button = await screen.findByTestId('wiki-pending-organize-all')
    expect(knowledgeApi.organizePending).not.toHaveBeenCalled()
    fireEvent.click(button)
    await waitFor(() =>
      expect(props.onJobStarted).toHaveBeenCalledWith(wikiJob('job-3', 'source-2'))
    )
    expect(knowledgeApi.pendingUnits).toHaveBeenCalledWith(
      'target',
      'wiki',
      { afterId: 'page-2' },
      100
    )
    expect(knowledgeApi.sources).toHaveBeenLastCalledWith('target', 'wiki', 'next-source', 100)
    const calls = vi.mocked(knowledgeApi.organizePending).mock.calls
    expect(calls.map(([, , ids]) => ids)).toEqual([
      sameSource.slice(0, 64).map(item => item.pendingId),
      ['part-64'],
      ['another'],
    ])
    expect(new Set(calls.map(call => call[3])).size).toBe(3)
    expect(screen.getByTestId('wiki-pending-started')).toHaveTextContent(
      'pendingUnits.batchStarted {"count":66,"jobs":3}'
    )
  })

  test('continues an interrupted submission with the same request key and keeps earlier receipts', async () => {
    vi.mocked(knowledgeApi.pendingUnits).mockResolvedValue({
      items: [
        unit('p1'),
        unit('p2', { sourceId: 'source-2' }),
        unit('p3', { sourceId: 'source-3' }),
      ],
      nextAfterId: null,
    })
    vi.mocked(knowledgeApi.sources).mockResolvedValue({
      items: [wikiSource('source'), wikiSource('source-2'), wikiSource('source-3')],
    })
    const organizePending = vi.mocked(knowledgeApi.organizePending)
    organizePending
      .mockResolvedValueOnce(wikiJob('job-1'))
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockResolvedValueOnce(wikiJob('job-2', 'source-2'))
      .mockResolvedValueOnce(wikiJob('job-3', 'source-3'))
    const { props } = renderUnits()

    fireEvent.click(await screen.findByTestId('wiki-pending-organize-all'))
    expect(await screen.findByRole('alert')).toHaveTextContent('pendingUnits.batchInterrupted')
    expect(organizePending).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('wiki-pending-organize')).toBeDisabled()
    const button = screen.getByTestId('wiki-pending-organize-all')
    expect(button).toHaveTextContent('pendingUnits.organizeAllContinue')
    fireEvent.click(button)
    await waitFor(() =>
      expect(props.onJobStarted).toHaveBeenLastCalledWith(wikiJob('job-3', 'source-3'))
    )
    expect(organizePending.mock.calls.map(call => call[2])).toEqual([
      ['p1'],
      ['p2'],
      ['p2'],
      ['p3'],
    ])
    expect(organizePending.mock.calls[2]).toEqual(organizePending.mock.calls[1])
    expect(screen.getByTestId('wiki-pending-started')).toHaveTextContent(
      'pendingUnits.batchStarted {"count":3,"jobs":3}'
    )
  })

  test.each(['account', 'library', 'target'])(
    'a %s change during submission retires the batch',
    async change => {
      vi.mocked(knowledgeApi.pendingUnits).mockResolvedValue({
        items: [unit('p1'), unit('p2', { sourceId: 'source-2' })],
        nextAfterId: null,
      })
      vi.mocked(knowledgeApi.sources).mockResolvedValue({
        items: [wikiSource('source'), wikiSource('source-2')],
      })
      let acknowledge!: (job: WikiJob) => void
      vi.mocked(knowledgeApi.organizePending).mockImplementation(
        () =>
          new Promise(resolve => {
            acknowledge = resolve
          })
      )
      const { props, rerender } = renderUnits()
      fireEvent.click(await screen.findByTestId('wiki-pending-organize-all'))
      await waitFor(() => expect(knowledgeApi.organizePending).toHaveBeenCalledTimes(1))
      if (change === 'library') rerender(<WikiPendingUnits {...props} libraryId="other-wiki" />)
      if (change === 'target') rerender(<WikiPendingUnits {...props} serverId="other-target" />)
      await act(async () => {
        if (change === 'account') notifyAccountContextChange(props.serverId)
        acknowledge(wikiJob('job-1'))
      })
      expect(knowledgeApi.organizePending).toHaveBeenCalledTimes(1)
      expect(props.onJobStarted).not.toHaveBeenCalled()
      const button = await screen.findByTestId('wiki-pending-organize-all')
      expect(button).toBeEnabled()
      expect(button).toHaveTextContent('pendingUnits.organizeAll')
      expect(button).not.toHaveTextContent('pendingUnits.organizeAllContinue')
    }
  )
})
