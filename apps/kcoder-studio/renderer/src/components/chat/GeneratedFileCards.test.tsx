import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import type { TurnFileChangesSummary, TurnFileChangeItem } from '@/types/api'
import { normalizeTurnFileChanges } from '@/features/workbench/turnFileChanges'
import { reviewEvidenceFixture } from '@/features/workbench/reviewEvidence.test-support'
import type { WorkbenchMessage } from '@/types/workbench'
import { WorkspaceHtmlPreviewContext } from '@/features/workbench/workspaceHtmlPreviewContext'
import { MessageList } from './MessageList'
import { generatedFiles } from './generatedFiles'
import '@/i18n'

const basic = { id: 'answer', role: 'assistant' as const, status: 'done' as const, createdAt: '2026-12-13T08:00:00Z' }
const target = { deviceId: 'office', workspacePath: 'C:\\Users\\Administrator', threadId: 'thread-A', taskId: 'task-A' }
const complete = { ...basic, taskId: target.taskId, turnId: 'turn-A', attemptId: 'attempt-A', content: '已生成。' }
function receipt(toolName: string, path = '行程.html', toolFailed = false) {
  return { ...reviewEvidenceFixture, observations: [{
    ...reviewEvidenceFixture.observations[0], toolName, toolFailed, process: null,
    artifacts: [{ path, sha256: 'b'.repeat(64) }],
  }] }
}
function output(path: string, size?: number, change: TurnFileChangeItem['change_type'] = 'created'): TurnFileChangeItem {
  return { path, size_bytes: size, change_type: change, binary: false, additions: 2, deletions: 0 }
}
function change(files: TurnFileChangeItem[]): TurnFileChangesSummary {
  return { version: 1, status: 'active', artifact_id: 'attempt-1', device_id: 'office',
    workspace_path: 'C:\\Users\\Administrator', files, file_count: files.length, additions: 4, deletions: 0 }
}

describe('generated files', () => {
  test.each(['write', 'edit', 'apply_patch', 'bash', 'PowerShell', 'REPL'])(
    'opens a successful %s artifact from the original task without a snapshot or a model link', tool => {
      const open = vi.fn()
      const message = { ...complete, reviewEvidence: receipt(tool, 'C:\\Users\\Administrator\\行程.html') }
      render(<MessageList messages={[message]} peerMessageAddress={target} onOpenWorkspaceFile={open} />)
      fireEvent.click(screen.getByTestId('generated-file-card'))
      expect(open).toHaveBeenCalledExactlyOnceWith('C:/Users/Administrator/行程.html', {
        generatedIn: { deviceId: 'office', workspacePath: target.workspacePath }, isDirectory: false, previewHtml: true,
      })
    })

  test('rejects read receipts, failed writes, missing provenance, stale targets and paths outside the workspace', () => {
    const cases = [
      receipt('read'), receipt('plugin__write'), receipt('write', 'failed.pdf', true),
      receipt('write', '..\\escape.pdf'), receipt('write', 'D:\\private.pdf'),
      { ...receipt('write'), threadId: 'other' }, { ...receipt('write'), attemptId: 'other' },
      { ...receipt('write'), turnId: 'other' }, { ...receipt('write'), evidenceId: 'invalid' },
    ]
    const messages = cases.map((reviewEvidence, i) => ({ ...complete, id: String(i), reviewEvidence }))
    render(<MessageList messages={messages} peerMessageAddress={target} onOpenWorkspaceFile={vi.fn()} />)
    expect(screen.queryByTestId('generated-file-card')).not.toBeInTheDocument()
  })

  test('a captured removal or revert takes priority over a write, retaining one size for a duplicate', () => {
    const report = { ...complete, reviewEvidence: receipt('write') }
    const show = (fileChanges: TurnFileChangesSummary) => <MessageList messages={[{ ...report, fileChanges }]}
      peerMessageAddress={target} onOpenWorkspaceFile={vi.fn()} />
    const snapshot = change([output('行程.html', 123)])
    const view = render(show(snapshot))
    expect(screen.getByTestId('generated-file-card')).toHaveTextContent('123 B')
    view.rerender(show({ ...snapshot, status: 'reverted' }))
    expect(screen.queryByTestId('generated-file-card')).not.toBeInTheDocument()
    view.rerender(show(change([output('行程.html', 123, 'deleted')])))
    expect(screen.queryByTestId('generated-file-card')).not.toBeInTheDocument()
  })

  test('a completed legacy write survives a folded process and belongs to the answer only once', () => {
    const tool: WorkbenchMessage = { ...complete, id: 'body', content: '', blocks: [{
      type: 'tool', id: 'write', toolName: 'write', toolInput: { file_path: '旧报告.docx' },
      toolOutput: 'written', status: 'done', createdAt: 1, completedAt: 2, subtaskId: 'attempt-A',
    }] }
    const show = (messages: WorkbenchMessage[]) => <MessageList messages={messages}
      peerMessageAddress={target} onOpenWorkspaceFile={vi.fn()} />
    const view = render(show([tool, { ...complete, status: 'streaming' }]))
    expect(screen.queryByTestId('generated-file-card')).not.toBeInTheDocument()
    view.rerender(show([tool, complete]))
    expect(screen.getByTestId('generated-file-card').closest('article')).toHaveTextContent('已生成。')
    view.rerender(show([tool]))
    expect(screen.getByTestId('generated-file-card')).toHaveTextContent('旧报告.docx')
  })
  test('renders two captured HTML outputs even without links or a review action', () => {
    const onOpen = vi.fn()
    const fileChanges = normalizeTurnFileChanges(change([
      output('南昌行程地图.html', 18432), output('南昌跨年情侣攻略.html', 479130, 'modified'),
    ]))
    render(<MessageList onOpenWorkspaceFile={onOpen} messages={[{ ...basic, content: '已更新。', fileChanges }]} />)
    const cards = screen.getAllByTestId('generated-file-card')
    expect(cards).toHaveLength(2)
    expect(cards[0]).toHaveTextContent('南昌行程地图.html')
    expect(cards[0]).toHaveTextContent('18 KB')
    expect(cards[1]).toHaveTextContent('467.9 KB')
    expect(onOpen).not.toHaveBeenCalled()
    fireEvent.click(cards[0])
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('C:/Users/Administrator/南昌行程地图.html', {
      previewHtml: true, isDirectory: false, generatedIn: { deviceId: 'office', workspacePath: 'C:\\Users\\Administrator' },
    })
  })

  test('preserves the body link but renders only one footer for a new document', () => {
    const onOpen = vi.fn()
    render(<MessageList onOpenWorkspaceFile={onOpen} messages={[{ ...basic, content: '[文件](report.pdf)',
      fileChanges: change([output('report.pdf'), output('report.pdf')]) }]} />)
    expect(screen.getByTestId('assistant-markdown-link')).toBeVisible()
    expect(screen.queryByTestId('codex-reference-card')).not.toBeInTheDocument()
    const card = screen.getByTestId('generated-file-card')
    expect(card).not.toHaveTextContent('0 B')
    fireEvent.click(card)
    expect(onOpen).toHaveBeenCalledWith('C:/Users/Administrator/report.pdf', expect.objectContaining({isDirectory: false}))
  })

  test('keeps the completed file after later turns and when restoring the conversation', () => {
    const first = { ...basic, content: '已生成', fileChanges: change([output('行程.html', 123)]) }
    const later = [
      first,
      { ...basic, id: 'question', role: 'user' as const, content: '还有吗？' },
      { ...basic, id: 'later', content: '没有修改文件。' },
    ]
    const open = vi.fn()
    const list = render(<MessageList onOpenWorkspaceFile={open} messages={[first]} />)
    list.rerender(<MessageList onOpenWorkspaceFile={open} messages={later} />)
    expect(screen.getByTestId('generated-file-card')).toHaveTextContent('123 B')
    list.unmount()
    render(<MessageList onOpenWorkspaceFile={open} messages={later} />)
    fireEvent.click(screen.getByTestId('generated-file-card'))
    expect(open).toHaveBeenCalledExactlyOnceWith('C:/Users/Administrator/行程.html', expect.objectContaining({ previewHtml: true }))
  })

  test('an expanded group survives row replacement but another answer starts collapsed', () => {
    const fileChanges = change(Array.from({length: 6}, (_, i) => output(`report-${i}.pdf`)))
    const show = (id: string, artifact: string) => <MessageList conversationKey="file-expansion-test"
      onOpenWorkspaceFile={vi.fn()} messages={[{ ...complete, id, fileChanges: { ...fileChanges, artifact_id: artifact } }]} />
    const list = render(show('live', 'report-A'))
    fireEvent.click(screen.getByTestId('toggle-generated-file-cards'))
    list.rerender(show('history', 'report-A'))
    expect(screen.getAllByTestId('generated-file-card')).toHaveLength(6)
    list.rerender(show('later', 'report-B'))
    expect(screen.getAllByTestId('generated-file-card')).toHaveLength(4)
    list.rerender(show('history', 'report-A'))
    fireEvent.click(screen.getByTestId('toggle-generated-file-cards'))
    expect(screen.getAllByTestId('generated-file-card')).toHaveLength(4)
  })

  test('excludes unsafe, removed and reverted outputs, expanding large sets without truncating them', () => {
    const files = change([output('../lost.txt'),output('D:/elsewhere/x.txt'),output('old.pdf', 2, 'deleted'),
      output('old.rs', 20, 'modified'),output('a/result.csv', 0),output('b/result.csv'),output('c.md'),output('d.py'),output('e.ts')])
    expect(generatedFiles(files)).toHaveLength(5)
    expect(generatedFiles({...files, status:'reverted'})).toHaveLength(0)
    const open = vi.fn()
    render(<MessageList onOpenWorkspaceFile={open} messages={[{ ...basic, content:'完成', fileChanges:files }]} />)
    const group = within(screen.getByTestId('generated-file-cards'))
    expect(group.getAllByTestId('generated-file-card')).toHaveLength(4)
    expect(group.getByText('0 B · a/result.csv')).toBeVisible()
    const toggle = group.getByRole('button', {name:'显示另外 1 个'})
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(group.queryByTitle('e.ts')).not.toBeInTheDocument()
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(group.getAllByTestId('generated-file-card')).toHaveLength(5)
    expect(open).not.toHaveBeenCalled()
    fireEvent.click(group.getByTitle('e.ts'))
    expect(open).toHaveBeenCalledExactlyOnceWith('C:/Users/Administrator/e.ts', expect.objectContaining({isDirectory:false}))
    fireEvent.click(group.getByRole('button', {name:'收起文件'}))
    expect(group.queryByTitle('e.ts')).not.toBeInTheDocument()
    expect(open).toHaveBeenCalledTimes(1)
  })

  test.each(['streaming','failed','cancelled','unknown'] as const)('does not promote %s output to delivery', status => {
    render(<MessageList onOpenWorkspaceFile={vi.fn()} messages={[{
      ...basic, ...(status === 'cancelled' ? { runtimeStatus: 'cancelled' as const } : { status }), content: '处理中', fileChanges: change([output('report.html')]),
    }]} />)
    expect(screen.queryByTestId('generated-file-card')).not.toBeInTheDocument()
  })

  test.each(['C:\\Users\\Administrator\\shanghai-3day-guide.html', '/work/旅行 计划.htm', 'report.xhtml'])(
    'a complete inline HTML path opens without a Markdown link or a snapshot: %s', path => {
      const open = vi.fn()
      render(<WorkspaceHtmlPreviewContext.Provider value={vi.fn()}>
        <MessageList onOpenWorkspaceFile={open} messages={[{ ...basic, content: '已更新 `' + path + '`：' }]} />
      </WorkspaceHtmlPreviewContext.Provider>)
      fireEvent.click(screen.getByTestId('assistant-inline-file'))
      expect(open).toHaveBeenCalledExactlyOnceWith(path, {previewHtml:true})
      expect(screen.queryByTestId('generated-file-card')).not.toBeInTheDocument()
    })

  test('does not turn a command, URL, fenced block or link label into a second action', () => {
    render(<MessageList onOpenWorkspaceFile={vi.fn()} messages={[{ ...basic,
      content:'`open report.html` `https://example.invalid/a.html` `../a.html` [`/a.html`](/a.html)\n\n```text\n/a.html\n```',
    }]} />)
    expect(screen.queryByTestId('assistant-inline-file')).not.toBeInTheDocument()
    expect(screen.getAllByTestId('assistant-markdown-link')).toHaveLength(1)
  })
})
