import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import '@/i18n'
import { knowledgeApi, type WikiPage } from '@/kcoder/knowledgeApi'
import { PAGE_CONTENT_COLUMN_MAX_WIDTH_CLASS } from '@/components/ui/page-content'
import { WikiReader } from '../WikiReader'

describe('WikiReader column', () => {
  test('reads in the shared widened page column instead of a local 48rem cap', () => {
    render(
      <WikiReader
        page={{
          revisionId: 'v1',
          humanEdited: false,
          draft: { pageId: 'p1', title: 'Overview', markdown: '# Overview\n\nBody', citations: [] },
        }}
        serverId="local"
        libraryId="wiki"
        sources={[]}
        isCurrent={() => true}
        onBack={vi.fn()}
        onUpdated={vi.fn()}
        canOrganize={false}
      />
    )

    const reader = screen.getByTestId('wiki-reader')
    expect(reader).toHaveClass(PAGE_CONTENT_COLUMN_MAX_WIDTH_CLASS, 'mx-auto')
    expect(reader).not.toHaveClass('max-w-3xl')
  })
})

describe('WikiReader verification', () => {
  const base = {
    revisionId: 'v1',
    humanEdited: false,
    draft: {
      pageId: 'p1',
      title: 'Overview',
      markdown: '# Overview\n\nVerified claim\n\nUnsupported claim\n\nTail',
      citations: [],
    },
  }
  const renderReader = (page: WikiPage, onUpdated = vi.fn()) =>
    render(
      <WikiReader
        page={page}
        serverId="local"
        libraryId="wiki"
        sources={[]}
        isCurrent={() => true}
        onBack={vi.fn()}
        onUpdated={onUpdated}
        canOrganize
      />
    )
  afterEach(() => vi.restoreAllMocks())

  const targetId = '48a9ea84-ad1b-5945-23f4-cf9a1d3536dc'
  const internalLink = `[[${targetId}|Related page]]`

  test.each([targetId, targetId.toUpperCase()])('opens Wiki body link %s in the same target and library without moving verification lines', async pageId => {
    vi.spyOn(knowledgeApi, 'links').mockResolvedValue({
      outgoing: [], incoming: [], outgoingTruncated: false, incomingTruncated: false,
    })
    const target = { ...base, draft: { ...base.draft, pageId } }
    const internalLink = `[[${pageId}|Related page]]`
    const read = vi.spyOn(knowledgeApi, 'page').mockResolvedValue(target)
    const onUpdated = vi.fn()
    renderReader({
      ...base,
      draft: {
        ...base.draft,
        markdown: `# Overview\n\nVerified claim\n\nRead ${internalLink} next.\n\n\`${internalLink}\`\n\n\`\`\`text\n${internalLink}\n\`\`\`\n\n\\${internalLink}\n\n[Documentation](https://example.com/docs)`,
      },
      verification: { status: 'partial', unverified: [{ firstLine: 5, lastLine: 5, verdict: 'unsupported' }] },
    }, onUpdated)

    const range = screen.getByTestId('wiki-unverified-range')
    expect(range).toHaveAttribute('data-verdicts', 'unsupported')
    expect(range.title).toMatch(/5/)
    const link = within(range).getByRole('button', { name: 'Related page' })
    expect(screen.getAllByText(internalLink)).toHaveLength(3)
    expect(screen.getByRole('link', { name: 'Documentation' })).toHaveAttribute('href', 'https://example.com/docs')
    expect(read).not.toHaveBeenCalled()
    fireEvent.click(link)
    await waitFor(() => expect(onUpdated).toHaveBeenCalledWith(target))
    expect(read).toHaveBeenCalledExactlyOnceWith('local', 'wiki', pageId)
  })

  test('keeps the current page if an inline destination is missing and ignores late navigation after a page change', async () => {
    vi.spyOn(knowledgeApi, 'links').mockResolvedValue({
      outgoing: [], incoming: [], outgoingTruncated: false, incomingTruncated: false,
    })
    vi.spyOn(knowledgeApi, 'conflicts').mockResolvedValue({ items: [], nextAfterId: null })
    let finishRead!: (page: WikiPage) => void
    const target = { ...base, draft: { ...base.draft, pageId: targetId } }
    const read = vi.spyOn(knowledgeApi, 'page')
      .mockRejectedValueOnce(new Error('knowledge page revision not found'))
      .mockReturnValueOnce(new Promise(resolve => { finishRead = resolve }))
    const props = {
      serverId: 'local', libraryId: 'wiki', sources: [], isCurrent: () => true,
      onBack: vi.fn(), onUpdated: vi.fn(), canOrganize: false,
    }
    const document = { ...base, draft: { ...base.draft, markdown: internalLink } }
    const view = render(<WikiReader {...props} page={document} />)

    const link = screen.getByRole('button', { name: 'Related page' })
    fireEvent.click(link)
    expect(await screen.findByRole('alert')).toHaveTextContent('knowledge page revision not found')
    expect(screen.getByRole('heading', { name: 'Overview' })).toBeVisible()
    expect(props.onUpdated).not.toHaveBeenCalled()
    fireEvent.click(link)
    expect(link).toHaveAttribute('aria-busy', 'true')
    view.rerender(<WikiReader {...props} libraryId="other-library" page={document} />)
    await act(async () => finishRead(target))
    expect(read).toHaveBeenLastCalledWith('local', 'wiki', targetId)
    expect(props.onUpdated).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('older targets without verification keep the plain reader', () => {
    renderReader(base)
    expect(screen.queryByTestId('wiki-verification-banner')).toBeNull()
    expect(screen.queryByTestId('wiki-verification-status')).toBeNull()
    expect(screen.queryByTestId('wiki-unverified-range')).toBeNull()
  })

  test('partial pages warn and highlight only the unverified body lines', () => {
    renderReader({
      ...base,
      verification: {
        status: 'partial',
        unverified: [{ firstLine: 5, lastLine: 5, verdict: 'unsupported' }],
      },
    })
    expect(screen.getByTestId('wiki-verification-banner')).toHaveAttribute('data-status', 'partial')
    const ranges = screen.getAllByTestId('wiki-unverified-range')
    expect(ranges).toHaveLength(1)
    expect(ranges[0]).toHaveAttribute('data-verdicts', 'unsupported')
    expect(ranges[0]).toHaveTextContent('Unsupported claim')
    expect(ranges[0]).not.toHaveTextContent('Verified claim')
    expect(ranges[0].getAttribute('title')).toMatch(/5/)
    expect(screen.queryByTestId('wiki-unverified-title')).toBeNull()
  })

  test('a title range marks the heading instead of the body', () => {
    renderReader({
      ...base,
      verification: {
        status: 'partial',
        unverified: [{ firstLine: 0, lastLine: 0, verdict: 'uncertain' }],
      },
    })
    expect(screen.getByTestId('wiki-unverified-title')).toHaveTextContent('Overview')
    expect(screen.queryByTestId('wiki-unverified-range')).toBeNull()
  })

  test.each(['verified', 'legacy', 'human_edited'] as const)(
    '%s pages show a status chip without a warning banner',
    status => {
      renderReader({ ...base, verification: { status, unverified: [] } })
      expect(screen.getByTestId('wiki-verification-status')).toHaveAttribute('data-status', status)
      expect(screen.queryByTestId('wiki-verification-banner')).toBeNull()
    }
  )

  test('a decision re-reads the page so highlights follow the open findings', async () => {
    vi.spyOn(knowledgeApi, 'findings').mockResolvedValue({
      items: [
        {
          findingId: 'f1',
          pageId: 'p1',
          revisionId: 'v1',
          jobId: 'job',
          verdict: 'unsupported',
          code: 'wiki_support_unsupported',
          firstLine: 5,
          lastLine: 5,
          bodyHash: 'h',
          current: true,
          createdAtMs: 1,
        },
      ],
      nextAfterId: null,
    })
    const decide = vi.spyOn(knowledgeApi, 'decideFinding').mockImplementation(async finding => ({
      ...(finding as never),
      decision: 'dismissed',
    }))
    const refreshed = { ...base, verification: { status: 'verified' as const, unverified: [] } }
    const read = vi.spyOn(knowledgeApi, 'page').mockResolvedValue(refreshed)
    const onUpdated = vi.fn()
    renderReader(
      {
        ...base,
        verification: {
          status: 'partial',
          unverified: [{ firstLine: 5, lastLine: 5, verdict: 'unsupported' }],
        },
      },
      onUpdated
    )
    fireEvent.click(screen.getByTestId('wiki-verification-findings-toggle'))
    fireEvent.click(await screen.findByTestId('wiki-finding-dismiss-f1'))
    await waitFor(() => expect(onUpdated).toHaveBeenCalledWith(refreshed))
    expect(decide.mock.calls[0][3]).toBe('v1')
    expect(read).toHaveBeenCalledWith('local', 'wiki', 'p1')
  })
})
