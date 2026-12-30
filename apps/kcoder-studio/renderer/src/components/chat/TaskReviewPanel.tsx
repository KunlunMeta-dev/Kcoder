import {
  TaskReviewOperations,
  type TaskReviewOperationsContext,
} from '@/features/task-comparison/TaskReviewOperations'
import { AlertCircle, File, Files, FolderGit2, Terminal } from 'lucide-react'
import styles from '@/features/task-comparison/TaskReview.module.css'
import type { WorkspaceFileOpenOptions } from '@/types/workspace-files'
import { NativeReviewEvidence } from './NativeReviewEvidence'
import { useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { WorkbenchMessage } from '@/types/workbench'
import { ToolBlocksDisplay } from './blocks/ToolBlocksDisplay'
import { taskFeedbackContext, taskReviewFacts } from './taskReview'
import { TaskCaptureObservation } from './TaskCaptureObservation'

const PAGE_SIZE = 10

function ReviewPages({
  page,
  lastPage,
  onChange,
  label,
  testIdPrefix,
}: {
  page: number
  lastPage: number
  onChange: (page: number) => void
  label: string
  testIdPrefix: string
}) {
  const { t } = useTranslation('chat')
  if (lastPage === 0) return null
  return (
    <nav aria-label={label} className="flex flex-wrap items-center gap-2">
      <Button
        variant="ghost"
        size="sm"
        className="min-h-11 md:min-h-8"
        data-testid={`${testIdPrefix}-previous`}
        disabled={page === 0}
        onClick={() => onChange(page - 1)}
      >
        {t('taskReview.previous')}
      </Button>
      <span>{t('taskReview.page', { page: page + 1, total: lastPage + 1 })}</span>
      <Button
        variant="ghost"
        size="sm"
        className="min-h-11 md:min-h-8"
        data-testid={`${testIdPrefix}-next`}
        disabled={page === lastPage}
        onClick={() => onChange(page + 1)}
      >
        {t('taskReview.next')}
      </Button>
    </nav>
  )
}

export function TaskReviewPanel({
  message,
  onAddToDraft,
  onOpenFile,
  onLoadFullTranscript,
  loadingFullTranscript,
  taskOperations,
  requirement = '',
  inDialog = false,
}: {
  message: WorkbenchMessage
  onAddToDraft?: (text: string, reviewReference?: string) => void
  onOpenFile?: (path: string, options?: WorkspaceFileOpenOptions) => void
  onLoadFullTranscript?: () => Promise<void> | void
  loadingFullTranscript?: boolean
  taskOperations?: TaskReviewOperationsContext
  requirement?: string
  inDialog?: boolean
}) {
  const { t } = useTranslation('chat')
  const [page, setPage] = useState(0)
  const [filePage, setFilePage] = useState(0)
  const commandSection = useRef<HTMLDetailsElement>(null)
  const [evidenceOpen, setEvidenceOpen] = useState(false)
  const facts = taskReviewFacts(message)
  if (!facts.visible)
    return taskOperations ? (
      <TaskReviewOperations context={taskOperations} message={message} requirement={requirement} />
    ) : null
  const lastPage = Math.max(0, Math.ceil(facts.commands.length / PAGE_SIZE) - 1)
  const currentPage = Math.min(page, lastPage)
  const commands = facts.commands.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE)
  const lastFilePage = Math.max(0, Math.ceil(facts.previewFiles.length / PAGE_SIZE) - 1)
  const currentFilePage = Math.min(filePage, lastFilePage)
  const files = facts.previewFiles.slice(
    currentFilePage * PAGE_SIZE,
    (currentFilePage + 1) * PAGE_SIZE
  )
  const failed = facts.commands.filter(block => block.status === 'error').length
  const unknown = facts.commands.filter(
    block =>
      block.status !== 'error' && (block.status === 'unknown' || block.toolOutput === undefined)
  ).length
  const jumpToIssue = () => {
    const section = commandSection.current
    const first = facts.commands.findIndex(
      block =>
        block.status === 'error' || block.status === 'unknown' || block.toolOutput === undefined
    )
    if (!section || first < 0) return
    setPage(Math.floor(first / PAGE_SIZE))
    section.open = true
    setEvidenceOpen(true)
    requestAnimationFrame(() => {
      if (!section.isConnected || !section.open) return
      section.querySelector('summary')?.focus({ preventScroll: true })
      section.scrollIntoView?.({ block: 'start', inline: 'nearest' })
    })
  }

  return (
    <section
      aria-label={t('taskReview.title')}
      className={styles.evidence}
      data-testid="task-review-panel"
    >
      {!inDialog && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>{t('taskReview.title')}</span>
          {onAddToDraft && (
            <Button
              variant="ghost"
              size="sm"
              className="min-h-11 md:min-h-8"
              data-testid="task-review-feedback"
              onClick={() =>
                onAddToDraft(
                  `${t('taskReview.feedbackContext')}\n\n${taskFeedbackContext(message)}\n\n${t('taskReview.feedbackPrompt')}`
                )
              }
            >
              {t('taskReview.requestChanges')}
            </Button>
          )}
        </div>
      )}
      {(failed > 0 || unknown > 0) && (
        <div className="flex min-w-0 flex-wrap items-center gap-2.5 rounded-xl bg-warning/10 px-3 py-1.5 text-sm">
          <AlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="min-w-0 flex-1 basis-48 space-y-1">
            {failed > 0 && (
              <p role="status" data-testid="task-review-failed">
                {t('taskReview.failedCommands', { count: failed })}
              </p>
            )}
            {unknown > 0 && (
              <p role="status" data-testid="task-review-unknown">
                {t('taskReview.unknownCommands', { count: unknown })}
              </p>
            )}
          </div>
          <Button
            variant="ghost"
            size="sm"
            type="button"
            className="ml-auto min-h-11 px-2 text-text-primary md:min-h-8"
            data-testid="task-review-jump-issue"
            onClick={jumpToIssue}
          >
            {t('taskReview.jump')}
          </Button>
        </div>
      )}
      {onOpenFile && files.length > 0 && (
        <div className="min-w-0 space-y-1" data-testid="task-review-files">
          <h3 className="mb-2 flex items-center gap-2 text-base font-semibold text-text-primary">
            <Files aria-hidden="true" className="size-4 text-text-secondary" />
            {t('taskReview.relatedFiles', { count: facts.previewFiles.length })}
          </h3>
          <ul className={styles.files}>
            {files.map(path => (
              <li key={path} className="min-w-0">
                <Button
                  variant="ghost"
                  size="sm"
                  className="min-h-11 max-w-full justify-start gap-2 px-2 text-text-primary md:min-h-8"
                  data-testid="task-review-open-file"
                  aria-label={path}
                  title={path}
                  onClick={() => onOpenFile(path)}
                >
                  <File aria-hidden="true" className="text-text-secondary" />
                  <span className="min-w-0 truncate" dir="auto">
                    {path.split(/[\\/]/).at(-1) || path}
                  </span>
                  <span className="ml-auto text-xs text-text-secondary">
                    {t('taskReview.fileVersion')}
                  </span>
                </Button>
              </li>
            ))}
          </ul>
          <p className="text-xs text-text-muted">{t('taskReview.currentFileScope')}</p>
          <ReviewPages
            page={currentFilePage}
            lastPage={lastFilePage}
            onChange={setFilePage}
            label={t('taskReview.filePages')}
            testIdPrefix="task-review-files"
          />
        </div>
      )}
      {facts.review ? (
        <NativeReviewEvidence
          evidence={facts.review}
          onOpenFile={onOpenFile}
          onAddToDraft={onAddToDraft}
        />
      ) : (
        <p data-testid="task-review-unverified">{t('reviewEvidence.unverified')}</p>
      )}
      {facts.capture && (
        <section className="space-y-2 border-t border-text-primary/10 pt-4 text-sm text-text-secondary">
          <h3 className="flex items-center gap-2 text-base font-semibold text-text-primary">
            <FolderGit2 aria-hidden="true" className="size-4 text-text-secondary" />
            {t('taskReview.workspace')}
          </h3>
          <TaskCaptureObservation capture={facts.capture} />
        </section>
      )}
      {facts.commands.length === 0 ? (
        <p className="text-sm text-text-secondary" data-testid="task-review-no-evidence">
          {t('taskReview.noCommands')}
        </p>
      ) : (
        <details
          ref={commandSection}
          className={styles.disclosure}
          data-testid="task-review-evidence"
          onToggle={event => setEvidenceOpen(event.currentTarget.open)}
        >
          <summary>
            <Terminal aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
            <span className="text-base font-medium">
              {t('taskReview.commands', { count: facts.commands.length })}
            </span>
          </summary>
          {evidenceOpen && (
            <div className="min-w-0 space-y-3 p-3 text-sm text-text-secondary">
              <p>{t('taskReview.evidenceScope')}</p>
              <ToolBlocksDisplay
                blocks={commands}
                isStreaming={false}
                forceExpanded
                showSummary={false}
                onLoadFullTranscript={onLoadFullTranscript}
                loadingFullTranscript={loadingFullTranscript}
              />
              <ReviewPages
                page={currentPage}
                lastPage={lastPage}
                onChange={setPage}
                label={t('taskReview.evidencePages')}
                testIdPrefix="task-review"
              />
            </div>
          )}
        </details>
      )}
      {!inDialog && onAddToDraft && (
        <p className="text-xs text-text-muted">{t('taskReview.draftOnly')}</p>
      )}
      {taskOperations && (
        <TaskReviewOperations
          context={taskOperations}
          message={message}
          requirement={requirement}
        />
      )}
    </section>
  )
}
