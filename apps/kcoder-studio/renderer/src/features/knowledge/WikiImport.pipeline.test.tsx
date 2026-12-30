import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { WikiImport } from './WikiImport'
import { KnowledgeContents } from './KnowledgeContents'
import { knowledgeApi, type WikiSource } from '@/kcoder/knowledgeApi'
import { pipelineJob } from './wikiPipeline.test-support'

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      `${key}${values ? ` ${JSON.stringify(values)}` : ''}`,
    i18n: { language: 'zh-CN' },
  }),
}))
vi.mock('@/kcoder/knowledgeApi', () => ({
  knowledgeApi: {
    fileCapabilities: vi.fn(async () => ({ items: [] })),
    jobs: vi.fn(),
    resumeJob: vi.fn(async () => ({})),
    pauseJob: vi.fn(async () => ({})),
    cancelJob: vi.fn(async () => ({})),
    startJob: vi.fn(async () => ({})),
    startJobAfterImport: vi.fn(async () => false),
    importFile: vi.fn(),
    pages: vi.fn(),
    page: vi.fn(),
    sources: vi.fn(async () => ({ items: [] })),
    imageImports: vi.fn(async () => ({ supported: false, items: [], nextAfterId: null })),
    pendingUnits: vi.fn(async () => ({ supported: false, items: [], nextAfterId: null })),
  },
}))
vi.mock('./WikiReader', () => ({
  WikiReader: () => <div data-testid="wiki-reader" />,
}))

const current = () => true
function props() {
  return {
    serverId: 'target',
    libraryId: 'library',
    isCurrent: current,
    onChanged: vi.fn(),
    sources: [
      { sourceId: 'source', revisionId: 'revision', title: 'Protocol source', bodyHash: 'hash' },
    ],
    refreshSignal: 0,
    canOrganize: true,
    onJobsChanged: vi.fn(),
  }
}

// QA: persisted stage failure -> exact job resume, organization gating, polling interruption
// -> retained records -> authority recovery. Fixtures isolate UI/RPC orchestration from models.
describe('Wiki stage recovery controls', () => {
  afterEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
  })
  test('a job outside the loaded source page can inspect and reorganize its recorded revision', async () => {
    const job = pipelineJob({
      status: 'failed',
      errorCode: 'repair_budget_exceeded',
      sourceId: 'source-11',
      sourceRevision: 'revision-11',
      sourceTitle: 'Source 11',
    })
    vi.mocked(knowledgeApi.jobs).mockResolvedValue({ items: [job] })
    const inspect = vi.fn()
    render(<WikiImport {...props()} onInspectSource={inspect} />)
    const viewSource = await screen.findByTestId('wiki-job-view-source')
    expect(viewSource).toBeEnabled()
    fireEvent.click(viewSource)
    const recordedSource = {
      sourceId: 'source-11',
      revisionId: 'revision-11',
      title: 'Source 11',
      bodyHash: '',
    }
    expect(inspect).toHaveBeenCalledWith(recordedSource)
    fireEvent.click(screen.getByTestId('wiki-job-control'))
    await waitFor(() =>
      expect(knowledgeApi.startJob).toHaveBeenCalledWith(
        'target',
        'library',
        recordedSource,
        'zh-CN',
        'reorganize:job'
      )
    )
    expect(knowledgeApi.cancelJob).toHaveBeenCalledWith('target', 'library', 'job')
  })
  test('the failure names its recorded topic/stage and continues the existing job', async () => {
    const job = pipelineJob({ status: 'failed', errorCode: 'invalid_evidence' })
    job.pipeline!.records[4].status = 'failed'
    job.pipeline!.resumeStage = job.pipeline!.records[4]
    vi.mocked(knowledgeApi.jobs).mockResolvedValue({ items: [job] })
    render(<WikiImport {...props()} />)
    await waitFor(() => expect(screen.getByTestId('wiki-job-control')).toBeEnabled())
    expect(screen.getByTestId('wiki-pipeline-unit-label')).toHaveTextContent(
      'Protocol compatibility'
    )
    expect(screen.getByTestId('wiki-job-control')).toHaveTextContent(
      'pipeline.resume {"stage":"pipeline.stage.verify"}'
    )
    fireEvent.click(screen.getByTestId('wiki-job-control'))
    await waitFor(() =>
      expect(knowledgeApi.resumeJob).toHaveBeenCalledWith('target', 'library', 'job')
    )
    expect(knowledgeApi.resumeJob).toHaveBeenCalledTimes(1)
    expect(knowledgeApi.cancelJob).not.toHaveBeenCalled()
  })

  test('a legacy review without a prepared candidate resumes instead of opening an empty review', async () => {
    const job = pipelineJob({ status: 'awaiting_review', reviewAvailable: false })
    vi.mocked(knowledgeApi.jobs).mockResolvedValue({ items: [job] })
    render(<WikiImport {...props()} />)
    await waitFor(() => expect(screen.getByTestId('wiki-job-control')).toBeEnabled())
    expect(screen.queryByTestId('wiki-review-open')).toBeNull()
    fireEvent.click(screen.getByTestId('wiki-job-control'))
    await waitFor(() =>
      expect(knowledgeApi.resumeJob).toHaveBeenCalledWith('target', 'library', 'job')
    )
  })

  test('a real prepared review still requires the review dialog', async () => {
    const job = pipelineJob({ status: 'awaiting_review', reviewAvailable: true, errorCode: 'review_required' })
    vi.mocked(knowledgeApi.jobs).mockResolvedValue({ items: [job] })
    render(<WikiImport {...props()} />)
    await waitFor(() => expect(screen.getByTestId('wiki-review-open')).toBeEnabled())
    expect(screen.queryByText(/jobErrors\.review_required/)).not.toBeInTheDocument()
    expect(screen.queryByTestId('wiki-job-control')).toBeNull()
    expect(knowledgeApi.resumeJob).not.toHaveBeenCalled()
  })

  test('organization remains independently gated and opening an old completed task does not announce new work', async () => {
    const job = pipelineJob({ status: 'completed' })
    vi.mocked(knowledgeApi.jobs).mockResolvedValue({ items: [job] })
    const host = props()
    render(<WikiImport {...host} canOrganize={false} />)
    await waitFor(() => expect(host.onJobsChanged).toHaveBeenCalledWith([job], false))
    expect(screen.getByTestId('wiki-file-import')).toBeDisabled()
    expect(screen.queryByText('organizationFinished')).toBeNull()
    expect(knowledgeApi.resumeJob).not.toHaveBeenCalled()
  })

  test('a rejected file does not block its valid sibling or allow duplicate retries', async () => {
    vi.mocked(knowledgeApi.jobs).mockResolvedValue({ items: [] })
    vi.mocked(knowledgeApi.fileCapabilities).mockResolvedValueOnce({
      supported: false, items: [], batchMaxFiles: 10, batchMaxBytes: 128 * 1024 * 1024,
    })
    const host = props()
    vi.mocked(knowledgeApi.importFile).mockResolvedValueOnce(host.sources[0])
    render(<WikiImport {...host} evidenceImportSupported />)
    const text = new File(['text'], 'guide.md')
    fireEvent.change(screen.getByTestId('wiki-import-files'), {
      target: { files: [new File(['no'], 'ignored.exe'), text, new File(['no'], 'vision.png')] },
    })
    const summary = await screen.findByText('batchProgress {"done":1,"total":3}')
    const failed = await screen.findByTestId('wiki-batch-failures')
    await waitFor(() => expect(failed).toHaveTextContent('batchStatus.failed 2'))
    expect(knowledgeApi.importFile).toHaveBeenCalledExactlyOnceWith(
      'target', 'library', text, expect.any(Function), false
    )
    expect(knowledgeApi.startJobAfterImport).not.toHaveBeenCalled()
    fireEvent.click(summary)
    expect(screen.getByText('ignored.exe')).toBeVisible()
    expect(screen.getByText(/errorFormat/)).toBeVisible()
    expect(screen.getByText(/imageRequiresOrganization/)).toBeVisible()
    expect(screen.queryByTestId('wiki-batch-retry')).not.toBeInTheDocument()
  })

  test('an over-limit batch has a visible explanation and uploads nothing', async () => {
    vi.mocked(knowledgeApi.jobs).mockResolvedValue({ items: [] })
    render(<WikiImport {...props()} evidenceImportSupported />)
    fireEvent.change(screen.getByTestId('wiki-import-files'), {
      target: { files: Array.from({ length: 11 }, (_, i) => new File(['text'], `${i}.md`)) },
    })
    expect(await screen.findByText('batchLimit')).toBeVisible()
    expect(knowledgeApi.importFile).not.toHaveBeenCalled()
    expect(knowledgeApi.startJob).not.toHaveBeenCalled()
  })

  test('a folded upload shows only confirmed failures alongside the saved source count', async () => {
    vi.mocked(knowledgeApi.jobs).mockResolvedValue({ items: [] })
    vi.mocked(knowledgeApi.fileCapabilities).mockResolvedValueOnce({
      supported: false, items: [], batchMaxFiles: 10, batchMaxBytes: 128 * 1024 * 1024,
    })
    const host = props()
    const source = host.sources[0]
    vi.mocked(knowledgeApi.importFile)
      .mockRejectedValueOnce(new Error('needs_vision: PDF has no extractable text'))
      .mockResolvedValueOnce(source)
      .mockResolvedValueOnce(source)
    render(<WikiImport {...host} evidenceImportSupported />)
    const input = screen.getByTestId('wiki-import-files')
    const pick = (...files: File[]) => fireEvent.change(input, { target: { files } })
    pick()
    expect(screen.queryByTestId('wiki-batch-failures')).not.toBeInTheDocument()
    expect(knowledgeApi.importFile).not.toHaveBeenCalled()

    pick(new File(['scan'], 'scan.pdf', { type: 'application/pdf' }), new File(['text'], 'text.txt'))
    await screen.findByText('batchProgress {"done":1,"total":2}')
    const failure = screen.getByTestId('wiki-batch-failures')
    expect(failure).toBeVisible()
    expect(failure).toHaveTextContent('batchStatus.failed 1')
    expect(failure.closest('details')).not.toHaveAttribute('open')
    expect(screen.getByText('errorNeedsText')).not.toBeVisible()
    await waitFor(() => expect(input).toBeEnabled())

    pick(new File(['text'], 'corrected.txt'))
    await screen.findByText('batchProgress {"done":1,"total":1}')
    expect(screen.queryByTestId('wiki-batch-failures')).not.toBeInTheDocument()
    expect(knowledgeApi.startJobAfterImport).not.toHaveBeenCalled()
  })

  test.each([
    { initialOrganization: false, organizationAtCommit: true, organize: false },
    { initialOrganization: true, organizationAtCommit: false, organize: true },
  ])('source saving preserves the submitted import intent with organization changing from $initialOrganization to $organizationAtCommit', async ({ initialOrganization, organizationAtCommit, organize }) => {
    vi.mocked(knowledgeApi.jobs).mockResolvedValue({ items: [] })
    const source = props().sources[0]
    let finishUpload!: (source: WikiSource) => void
    vi.mocked(knowledgeApi.importFile).mockImplementationOnce(() =>
      new Promise(resolve => { finishUpload = resolve })
    )
    const inspect = vi.fn()
    const host = { ...props(), canImportEvidence: true, evidenceImportSupported: true, onInspectSource: inspect }
    const pane = render(<WikiImport {...host} canOrganize={initialOrganization} />)
    expect(screen.getByTestId('wiki-file-import')).toHaveAccessibleName('importOnly')
    expect(screen.getByTestId('wiki-import-files')).toHaveAttribute('aria-label', 'importOnly')
    if (organize) fireEvent.click(screen.getByRole('checkbox', { name: 'organizeOnImport' }))
    expect(screen.getByTestId('wiki-file-import')).toHaveAccessibleName(organize ? 'importText' : 'importOnly')
    expect(screen.getByTestId('wiki-import-files')).toHaveAttribute('aria-label', organize ? 'importText' : 'importOnly')
    expect(screen.getByTestId('wiki-file-import')).toBeEnabled()
    fireEvent.change(screen.getByTestId('wiki-import-files'), {
      target: { files: [new File(['evidence'], 'test.txt', { type: 'text/plain' })] },
    })
    await waitFor(() => expect(knowledgeApi.importFile).toHaveBeenCalledTimes(1))
    pane.rerender(<WikiImport {...host} canOrganize={organizationAtCommit} />)
    await act(async () => finishUpload(source))
    expect(await screen.findByText('batchStatus.saved')).toBeInTheDocument()
    expect(knowledgeApi.startJob).not.toHaveBeenCalled()
    expect(knowledgeApi.startJobAfterImport).toHaveBeenCalledTimes(organize ? 1 : 0)
    fireEvent.click(screen.getByText('test.txt'))
    expect(inspect).toHaveBeenCalledWith(source)
  })

  test('an old target without file descriptors retains the explicit Wiki v1 import fallback', async () => {
    vi.mocked(knowledgeApi.fileCapabilities).mockResolvedValueOnce({
      supported: false,
      items: [],
      batchMaxFiles: 10,
      batchMaxBytes: 128 * 1024 * 1024,
    })
    vi.mocked(knowledgeApi.jobs).mockResolvedValue({ items: [] })
    render(<WikiImport {...props()} />)
    await waitFor(() => expect(knowledgeApi.fileCapabilities).toHaveBeenCalled())
    expect(screen.getByTestId('wiki-import-files')).toHaveAttribute(
      'accept',
      expect.stringContaining('.md')
    )
  })

  test.each(['fixture.md', 'fixture.docx'])(
    'reading another page while importing %s retains the accepted source handoff',
    async title => {
      const source = { sourceId: 'accepted', revisionId: 'v2', title, bodyHash: 'hash' }
      const existing = { pageId: 'existing', revisionId: 'v1', title: 'Existing page', kind: 'source', humanEdited: false }
      vi.mocked(knowledgeApi.pages).mockResolvedValue({ items: [existing] })
      vi.mocked(knowledgeApi.page).mockResolvedValue({
        revisionId: 'v1', humanEdited: false,
        draft: { pageId: existing.pageId, title: existing.title, markdown: 'Example', citations: [] },
      })
      vi.mocked(knowledgeApi.fileCapabilities).mockResolvedValueOnce({
        supported: false, items: [], batchMaxFiles: 10, batchMaxBytes: 128 * 1024 * 1024,
      })
      vi.mocked(knowledgeApi.jobs).mockResolvedValue({ items: [] })
      let accept!: (value: WikiSource) => void
      const upload = new Promise<WikiSource>(resolve => { accept = resolve })
      vi.mocked(knowledgeApi.importFile).mockReturnValueOnce(upload)
      render(<KnowledgeContents {...props()} canRetrieve={false} />)

      const input = screen.getByTestId('wiki-import-files')
      const file = new File(['owned input'], title)
      fireEvent.change(input, { target: { files: [file] } })
      await waitFor(() => expect(knowledgeApi.importFile).toHaveBeenCalledTimes(1))
      fireEvent.click(await screen.findByTestId('wiki-page-row-existing'))
      await screen.findByTestId('wiki-reader')
      expect(screen.queryByTestId('wiki-import-files')).not.toBeInTheDocument()
      expect(knowledgeApi.startJob).not.toHaveBeenCalled()

      await act(async () => accept(source))
      expect(knowledgeApi.startJob).toHaveBeenCalledExactlyOnceWith('target', 'library', source, 'zh-CN')
      expect(knowledgeApi.importFile).toHaveBeenCalledTimes(1)
    }
  )

  test('the authority labels jobs whose sources are outside the loaded source page', async () => {
    const job = pipelineJob({
      sourceId: 'outside-first-source-page',
      sourceTitle: 'Unloaded source.pdf',
    })
    vi.mocked(knowledgeApi.jobs).mockResolvedValue({ items: [job] })
    render(<WikiImport {...props()} sources={[]} />)
    await waitFor(() =>
      expect(screen.getByTestId('wiki-job-row-job')).toHaveTextContent('Unloaded source.pdf')
    )
  })

  test('a lost status connection preserves records and disables actions until authoritative recovery', async () => {
    vi.useFakeTimers()
    const job = pipelineJob()
    vi.mocked(knowledgeApi.jobs)
      .mockResolvedValueOnce({ items: [job] })
      .mockRejectedValueOnce(new Error('transport interrupted'))
      .mockResolvedValue({ items: [{ ...job, status: 'completed' }] })
    const host = props()
    const { container } = render(<WikiImport {...host} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(screen.getByTestId('wiki-pipeline-step-check')).toHaveAttribute('data-state', 'running')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(screen.getByText('statusRetrying')).toBeVisible()
    expect(screen.getByTestId('wiki-pipeline-step-check')).toHaveAttribute('data-state', 'running')
    expect(screen.getByTestId('wiki-job-control')).toBeDisabled()
    expect(container.querySelector('.animate-spin')).toBeNull()
    expect(host.onJobsChanged).toHaveBeenLastCalledWith([job], true)
    expect(screen.queryByText('organizationFinished')).toBeNull()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(screen.getByText('organizationFinished')).toBeVisible()
    expect(host.onJobsChanged).toHaveBeenLastCalledWith([{ ...job, status: 'completed' }], false)
    expect(knowledgeApi.resumeJob).not.toHaveBeenCalled()
  })

  test('a refreshed observation discards an older in-flight round without announcing completion', async () => {
    vi.useFakeTimers()
    const first = pipelineJob()
    const latest = pipelineJob({ id: 'newest-job' })
    let oldRound: (value: { items: (typeof first)[] }) => void = () => {}
    vi.mocked(knowledgeApi.jobs)
      .mockResolvedValueOnce({ items: [first] })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            oldRound = resolve
          })
      )
      .mockResolvedValue({ items: [latest] })
    const host = props()
    const view = render(<WikiImport {...host} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    view.rerender(<WikiImport {...host} refreshSignal={1} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(screen.getByTestId('wiki-job-row-newest-job')).toBeInTheDocument()
    await act(async () => {
      oldRound({ items: [{ ...first, status: 'completed' }] })
    })
    expect(screen.getByTestId('wiki-job-row-newest-job')).toBeInTheDocument()
    expect(screen.queryByText('organizationFinished')).toBeNull()
    expect(host.onJobsChanged).toHaveBeenLastCalledWith([latest], false)
  })

  test('an idle view discovers a job completed outside this view without manual refresh', async () => {
    vi.useFakeTimers()
    const job = pipelineJob({ status: 'completed' })
    vi.mocked(knowledgeApi.jobs)
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValue({ items: [job] })
    const host = props()
    render(<WikiImport {...host} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(knowledgeApi.jobs).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000)
    })
    expect(screen.getByText('organizationFinished')).toBeVisible()
    expect(host.onChanged).toHaveBeenCalledTimes(1)
    expect(host.onJobsChanged).toHaveBeenLastCalledWith([job], false)
  })

  test('hidden observations stop and a foreground view rejects a late old snapshot', async () => {
    vi.useFakeTimers()
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    const first = pipelineJob()
    const currentJob = pipelineJob({ id: 'current-job' })
    let finish!: (value: { items: (typeof first)[] }) => void
    vi.mocked(knowledgeApi.jobs)
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finish = resolve
          })
      )
      .mockResolvedValue({ items: [currentJob] })
    const host = props()
    render(<WikiImport {...host} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    Object.defineProperty(document, 'visibilityState', { value: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000)
    })
    expect(knowledgeApi.jobs).toHaveBeenCalledTimes(1)
    Object.defineProperty(document, 'visibilityState', { value: 'visible' })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(screen.getByTestId('wiki-job-row-current-job')).toBeInTheDocument()
    await act(async () => finish({ items: [{ ...first, status: 'completed' }] }))
    expect(host.onJobsChanged).toHaveBeenLastCalledWith([currentJob], false)
    expect(host.onChanged).not.toHaveBeenCalled()
    expect(knowledgeApi.pauseJob).not.toHaveBeenCalled()
  })

  test('returning online refreshes an idle view immediately', async () => {
    vi.useFakeTimers()
    vi.mocked(knowledgeApi.jobs)
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValue({ items: [pipelineJob()] })
    render(<WikiImport {...props()} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(knowledgeApi.jobs).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('wiki-job-row-job')).toBeInTheDocument()
  })
  test('tool-incapable organization models recover by rebinding the current model', async () => {
    for (const [status, errorCode] of [
      ['paused', 'organization_model_tools_unsupported'],
      ['failed', 'organization_model_tools_rejected'],
    ] as const) {
      vi.mocked(knowledgeApi.jobs).mockResolvedValue({
        items: [pipelineJob({ status, errorCode })],
      })
      const view = render(<WikiImport {...props()} />)
      const control = await screen.findByTestId('wiki-job-control')
      expect(control).toHaveTextContent('jobRebindModel')
      expect(screen.getByTestId('wiki-job-row-job')).toHaveTextContent(`jobErrors.${errorCode}`)
      await waitFor(() => expect(control).toBeEnabled())
      fireEvent.click(control)
      await waitFor(() =>
        expect(knowledgeApi.resumeJob).toHaveBeenLastCalledWith('target', 'library', 'job', {
          rebindOrganizationModel: true,
        })
      )
      view.unmount()
    }
  })

  test('a failed model request can retry the original stage or explicitly rebind the same job', async () => {
    vi.mocked(knowledgeApi.jobs).mockResolvedValue({
      items: [{ ...pipelineJob({ status: 'failed', errorCode: 'provider_error' }),
        errorDetail: 'Provider error: rate_limit_error; HTTP 429. Response details withheld.' }],
    })
    render(<WikiImport {...props()} />)
    const retry = await screen.findByTestId('wiki-job-control')
    const rebind = screen.getByTestId('wiki-job-rebind-model')
    expect(screen.getByTestId('wiki-job-row-job')).toHaveTextContent('jobErrors.provider_rate_limited')
    expect(rebind).toHaveTextContent('jobRebindModel')
    await waitFor(() => expect(retry).toBeEnabled())
    fireEvent.click(retry)
    await waitFor(() => expect(knowledgeApi.resumeJob).toHaveBeenLastCalledWith('target', 'library', 'job'))
    await waitFor(() => expect(rebind).toBeEnabled())
    fireEvent.click(rebind)
    await waitFor(() => expect(knowledgeApi.resumeJob).toHaveBeenLastCalledWith('target', 'library', 'job', {
      rebindOrganizationModel: true,
    }))
    expect(knowledgeApi.startJob).not.toHaveBeenCalled()
  })
  test('file-contract reorganization of a review needs the capability and a confirmation', async () => {
    const job = pipelineJob({ status: 'awaiting_review', reviewAvailable: true })
    vi.mocked(knowledgeApi.jobs).mockResolvedValue({ items: [job] })
    const legacy = render(<WikiImport {...props()} />)
    expect(await screen.findByTestId('wiki-review-open')).toBeInTheDocument()
    await waitFor(() => expect(knowledgeApi.pendingUnits).toHaveBeenCalled())
    expect(screen.queryByTestId('wiki-review-reorganize')).toBeNull()
    legacy.unmount()
    vi.mocked(knowledgeApi.pendingUnits).mockResolvedValue({ items: [], nextAfterId: null })
    render(<WikiImport {...props()} />)
    fireEvent.click(await screen.findByTestId('wiki-review-reorganize'))
    expect(knowledgeApi.resumeJob).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('wiki-review-reorganize-apply'))
    await waitFor(() =>
      expect(knowledgeApi.resumeJob).toHaveBeenCalledWith('target', 'library', 'job', {
        reorganize: true,
      })
    )
  })
  test('a pending unit links to the organization task it started', async () => {
    vi.mocked(knowledgeApi.jobs).mockResolvedValue({ items: [pipelineJob({ status: 'running' })] })
    vi.mocked(knowledgeApi.pendingUnits).mockResolvedValue({
      items: [
        {
          pendingId: 'p1',
          jobId: 'origin',
          sourceId: 'source',
          sourceRevision: 'revision',
          unitId: 'u1',
          chunkIds: ['c1'],
          firstLine: 1,
          lastLine: 4,
          reasonCode: 'wiki_page_withheld',
          status: 'organizing',
          organizeJobId: 'job',
          createdAtMs: 1,
        },
      ],
      nextAfterId: null,
    })
    render(<WikiImport {...props()} />)
    fireEvent.click(await screen.findByTestId('wiki-pending-p1-job'))
    expect(screen.getByTestId('wiki-job-row-job')).toHaveFocus()
  })
})
