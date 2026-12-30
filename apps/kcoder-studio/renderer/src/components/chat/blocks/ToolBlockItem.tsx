import { toolActivityName } from '../../../../../shared/toolActivityName'
import { ApprovalActivity } from '../ApprovalActivity'
import { usePendingApproval } from '../useApprovalActivity'
import { useVisibleNow } from '@/hooks/useVisibleNow'
import { NativeWebToolOutput } from './NativeWebToolOutput'
import { NativeWebSources } from './NativeWebSources'
import { isActiveToolCallStatus } from '@wegent/chat-core'
import { ThinkingElapsedTime } from '../ThinkingElapsedTime'
import { WidgetMessageArtifacts } from '../widgets/WidgetMessageBoundary'
import { ToolImageObservations } from './ToolImageObservations'
import { hasToolImageObservations } from '@/kcoder/toolObservationOutput'
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import {
  AlertCircle,
  Brain,
  CheckCircle2,
  ChevronDown,
  Circle,
  CircleDotDashed,
  CircleHelp,
  CirclePause,
  CircleStop,
  Clock3,
  Copy,
  CopyCheck,
  DatabaseSearch,
  FileDiff,
  FileInput,
  FilePlus2,
  Hourglass,
  Image,
  LoaderCircle,
  ScrollText,
  Search,
  Wrench,
} from 'lucide-react'
import i18n from '@/i18n'
import { useTranslation } from '@/hooks/useTranslation'
import { ToolCatalogIcon } from '@/kcoder/toolsCatalog'
import {
  ToolsCatalogContext,
  toolDisplayName,
  type ToolCatalogEntry,
} from '@/kcoder/toolsCatalogContext'
import { terminalOutputToText } from '@/lib/terminal-text'
import type { TurnFileChangeItem, TurnFileChangesSummary } from '@/types/api'
import type { ProcessingBlock, ToolBlock } from '@/types/workbench'
import type { WorkspaceFileOpenOptions } from '@/types/workspace-files'
import { AssistantMarkdown } from '../AssistantMarkdown'
import { AssistantPlanCard, type AssistantPlanOpenRequest } from '../AssistantPlanCard'
import { resolveDirectMarkdownImageSrc } from '../assistantMarkdownLinks'
import { parseUnifiedDiff } from '../parseUnifiedDiff'
import {
  getToolActivityFilePaths,
  getToolActivityKind,
  isWebSearchToolName,
  isWebFetchToolName,
} from './toolBlockActivity'
import {
  getFileInputPath,
  getFileInputPaths,
  getInputField,
  isCommandToolName,
  isFileCreateToolName,
  isFileEditToolName,
  isGuidanceToolName,
  isImageViewToolName,
  isFileReadToolName,
  isSubagentToolName,
  isTodoWriteToolName,
} from './toolBlockKinds'
import { WebSearchActivityRows } from './WebSearchSources'
import { getWebSearchActivityItems } from './webSearchActivity'
import { usePersistentProcessingExpansion } from './processingExpansionState'
import { useInitialConversationPreferences } from '@/features/appearance/useConversationPreferences'
import { ToolLineProgress } from './ToolLineProgress'
import {
  isKnowledgeServerToolName,
  knowledgeServerSummary,
  parseKnowledgeServerResult,
} from '@/features/knowledge-hub/knowledgeServerTool'
import { KnowledgeServerResultDetail } from '@/features/knowledge-hub/KnowledgeServerCitations'

const THINKING_PREVIEW_MAX_LENGTH = 96
const INLINE_DIFF_MAX_LINES = 96

interface ToolBlockItemProps {
  block: ProcessingBlock
  compact?: boolean
  shimmer?: boolean
  durationStartedAt?: number
  durationEndAt?: number
  fileEditDurations?: FileEditDurationsByBlock
  forceExpanded?: boolean
  stateKey?: string
  nestedDisclosure?: boolean
  onOpenWorkspaceFile?: (path: string, options?: WorkspaceFileOpenOptions) => void
  onOpenAssistantPlan?: (request: AssistantPlanOpenRequest) => void
  onLoadFullTranscript?: () => Promise<void> | void
  loadingFullTranscript?: boolean
  onExpandedChange?: (expanded: boolean) => void
}

export function ToolBlockItem({
  block,
  shimmer = false,
  durationStartedAt,
  durationEndAt,
  fileEditDurations,
  forceExpanded = false,
  stateKey,
  nestedDisclosure = false,
  onOpenWorkspaceFile,
  onOpenAssistantPlan,
  onLoadFullTranscript,
  loadingFullTranscript = false,
  onExpandedChange,
}: ToolBlockItemProps) {
  const catalog = useContext(ToolsCatalogContext)
  const approval = usePendingApproval([block])
  const catalogEntry = catalog.get(block.type === 'tool' ? block.toolName : '')
  const { t } = useTranslation('chat')
  const preferences = useInitialConversationPreferences()
  const initialExpanded = !nestedDisclosure && !preferences.toolsCollapsedByDefault
  const [userExpanded, setUserExpanded] = usePersistentProcessingExpansion(
    stateKey,
    initialExpanded
  )
  const timing = block.type === 'tool' ? block.backgroundTiming : undefined
  const isRunning = timing ? timing.status === 'running' : isActiveToolCallStatus(block.status)
  const previouslyRunning = useRef(isRunning)
  useLayoutEffect(() => {
    if (previouslyRunning.current && !isRunning && preferences.toolsCollapsedByDefault) {
      setUserExpanded(false)
    }
    previouslyRunning.current = isRunning
  }, [isRunning, preferences.toolsCollapsedByDefault, setUserExpanded])
  const interrupted = block.type === 'tool' && block.status === 'unknown' && block.rawStatus === 'interrupted'
  const duration = interrupted && (!block.completedAt || block.completedAt <= block.createdAt)
    ? t('toolStatus.durationUnknown')
    : <ToolDurationText
    key={timing?.runId ?? block.id}
    startedAt={timing?.startedAtMs ?? durationStartedAt ?? block.createdAt}
    fallbackEndAt={timing?.completedAtMs ?? durationEndAt ?? block.completedAt}
    isRunning={isRunning}
  />
  const includeRaw = nestedDisclosure || block.type === 'tool' && !!block.recordedDetails
  const hasDetail = block.type === 'tool' && (Boolean(block.webSources) || hasBlockDetail(block) ||
    includeRaw && (block.toolInput !== undefined || block.toolOutput !== undefined))
  const expanded = hasDetail && (forceExpanded || userExpanded)

  useLayoutEffect(() => {
    if (block.type === 'tool') onExpandedChange?.(expanded)
  }, [block.type, expanded, onExpandedChange])

  if (approval) return <ApprovalActivity approval={approval} />
  if (block.type === 'thinking') {
    return (
      <ThinkingBlockItem
        block={block}
        isRunning={isRunning}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
      />
    )
  }
  if (block.type === 'text') {
    return (
      <ProcessTextBlockItem
        block={block}
        isRunning={isRunning}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
      />
    )
  }
  if (block.type === 'plan') {
    return <PlanBlockItem block={block} onOpenAssistantPlan={onOpenAssistantPlan} />
  }
  if (block.type === 'file_changes') {
    return (
      <ProcessFileChangesBlockItem
        block={block}
        shimmer={shimmer}
        fileEditDurations={fileEditDurations}
        onExpandedChange={onExpandedChange}
      />
    )
  }

  if (block.status !== 'unknown' && isTodoWriteToolName(block.toolName)) {
    if (nestedDisclosure) return (
      <details className="process-activity-group min-w-0 text-sm" data-processing-block-id={block.id}>
        <summary aria-label={toolRunLabel(block)}
          className="process-summary-line flex cursor-pointer items-center gap-1 text-text-secondary">
          <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="process-summary-text truncate">{toolRunLabel(block)}</span>
        </summary>
        <TodoWriteBlock block={block} />
      </details>
    )
    return <TodoWriteBlock block={block} />
  }
  if (isSubagentToolName(block.toolName)) {
    return <SubagentToolBlock block={block} summaryLabel={nestedDisclosure ? toolRunLabel(block) : undefined}
      durationStartedAt={durationStartedAt} durationEndAt={durationEndAt} />
  }

  const { icon, label: activityLabel } = getBlockLabel(
    block,
    {
      waitRunning: t('tool_activity.wait_running'),
      waitDone: t('tool_activity.wait_done'),
      waitError: t('tool_activity.wait_error'),
      callRunning: name => t('tool_activity.call_running', { name }),
      callDone: name => t('tool_activity.call_done', { name }),
      callError: name => t('tool_activity.call_error', { name }),
      fileCount: count => t('tool_activity.file_count', { count }),
      fileFallback: t('tool_activity.file_fallback'),
      searchRunning: t('tool_activity.search_running'),
      searchDone: t('tool_activity.search_done'),
      searchError: t('tool_activity.search_error'),
      imageView: filename => t('tool_activity.image_view', { filename }),
      imageViewFallback: t('tool_activity.image_view_fallback'),
    },
    catalogEntry
  )
  // Keep the server knowledge base result summary inside grouped rows too.
  const stoppedCommand = interrupted ? getInputField(block, 'command', 'cmd', 'commandLine') : undefined
  const label = interrupted
    ? t('tool_activity.run_interrupted', { name: stoppedCommand
        ? truncate(stoppedCommand.split('\n')[0], 40)
        : toolBlockDisplayName(block.toolName, catalogEntry) })
    : nestedDisclosure && !isKnowledgeServerToolName(block.toolName) ? toolRunLabel(block) :
    block.status === 'generating_arguments'
      ? t('tool_input_progress.preparing', {
          name:
            block.toolName === 'tool_search'
              ? t('toolSearch.title')
              : block.toolName === 'tool_execute'
                ? t('toolSearch.executeTitle')
                : toolBlockDisplayName(block.toolName, catalogEntry),
        })
      : activityLabel
  const workspaceFilePath = getWorkspaceFilePath(block)
  const labelContent = (
    <>
      {icon}
      <span className={`process-summary-text min-w-0 truncate ${isRunning || shimmer ? 'tool-activity-shimmer' : ''}`}>
        {label}
      </span>
      {isRunning && <LoaderCircle className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />}
    </>
  )

  return (
    <div className="process-activity-group min-w-0 overflow-x-clip text-sm" data-processing-block-id={block.id}>
      <div
        className="process-summary-line flex w-full max-w-full items-center gap-1.5 text-text-secondary"
      >
        {workspaceFilePath && onOpenWorkspaceFile ? (
          <button
            type="button"
            onClick={() => onOpenWorkspaceFile(workspaceFilePath)}
            aria-label={label}
            className="flex min-w-0 items-center gap-1.5 hover:text-text-primary"
          >
            {labelContent}
          </button>
        ) : hasDetail ? (
          <button
            type="button"
            data-tool-detail-toggle
            aria-label={label}
            aria-expanded={expanded}
            onClick={() => setUserExpanded(value => !value)}
            className="flex min-w-0 items-center gap-1.5 hover:text-text-primary"
          >
            {labelContent}
          </button>
        ) : (
          <span className="flex min-w-0 items-center gap-1.5">{labelContent}</span>
        )}
        {hasDetail ? (
          <button
            type="button"
            data-tool-detail-toggle
            onClick={() => setUserExpanded(value => !value)}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-secondary hover:bg-muted hover:text-text-primary"
            aria-label={t(expanded ? 'toolStatus.collapse' : 'toolStatus.expand')}
            aria-expanded={expanded}
          >
            <svg
              className={`h-3 w-3 transition-transform ${expanded ? '' : '-rotate-90'}`}
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
            </svg>
          </button>
        ) : null}
        <ToolLineProgress
          id={block.id}
          running={isRunning}
          generatedLineProgress={block.generatedLineProgress}
        />
        <span
          data-testid="tool-block-duration"
          className="ml-auto min-w-12 shrink-0 pl-2 text-right font-mono text-xs tabular-nums text-text-muted"
        >
          {duration}
        </span>
      </div>
      {expanded ? (
        <div className="mt-2 min-w-0 overflow-x-clip">
          {renderBlockDetail(block, { onLoadFullTranscript, loadingFullTranscript, includeRaw })}
          {block.webSources ? <NativeWebSources receipt={block.webSources} embedded /> : null}
        </div>
      ) : null}
      <WidgetMessageArtifacts preview toolCallId={block.id} />
    </div>
  )
}

type TodoItemState = 'pending' | 'in_progress' | 'completed'

interface TodoItem {
  content: string
  activeForm?: string
  status: TodoItemState
}

function TodoWriteBlock({ block }: { block: ToolBlock }) {
  const { t } = useTranslation('chat')
  const todos = getTodoItems(block.toolInput)
  const isRunning = isActiveToolCallStatus(block.status)
  const failed = block.status === 'error'
  const failureMessage = failed
    ? (getToolFailureMessage(block.toolOutput) ?? t('tool_activity.todo_error_fallback'))
    : null
  const title = failed ? t('tool_activity.todo_error') : t('tool_activity.todo_title')

  return (
    <section
      className="min-w-0 rounded-lg bg-surface px-3 py-2 text-sm"
      data-processing-block-id={block.id}
      data-testid="todo-write-block"
      aria-label={title}
      role={failed ? 'alert' : undefined}
      aria-live={failed ? 'assertive' : undefined}
    >
      <div className="flex min-h-7 items-center gap-2 text-text-secondary">
        {failed ? (
          <AlertCircle
            className="h-4 w-4 shrink-0 text-red-500"
            data-testid="todo-write-error-icon"
            aria-hidden="true"
          />
        ) : isRunning ? (
          <LoaderCircle className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
        ) : (
          <CheckCircle2
            className="h-4 w-4 shrink-0"
            data-testid="todo-write-success-icon"
            aria-hidden="true"
          />
        )}
        <span className={`font-medium ${failed ? 'text-red-500' : ''}`}>{title}</span>
        {todos.length > 0 ? (
          <span className="text-xs text-text-muted">
            {t('tool_activity.todo_progress', {
              completed: todos.filter(item => item.status === 'completed').length,
              total: todos.length,
            })}
          </span>
        ) : null}
      </div>
      {failureMessage ? (
        <p className="mt-1 break-words text-xs text-red-500" data-testid="todo-write-error">
          {failureMessage}
        </p>
      ) : null}
      {todos.length > 0 ? (
        <ul className="mt-1 flex min-w-0 flex-col gap-1" aria-label={t('tool_activity.todo_title')}>
          {todos.map((todo, index) => {
            const content =
              todo.status === 'in_progress' && todo.activeForm ? todo.activeForm : todo.content
            return (
              <li
                key={`${index}:${todo.content}`}
                className="flex min-w-0 items-start gap-2 py-0.5 text-text-secondary"
                data-testid="todo-write-item"
              >
                <span
                  className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center"
                  data-testid={`todo-write-item-${todo.status}`}
                  title={t(`tool_activity.todo_${todo.status}`)}
                >
                  {todo.status === 'completed' ? (
                    <CheckCircle2 className="h-4 w-4 text-green-600" aria-hidden="true" />
                  ) : todo.status === 'in_progress' ? (
                    <CircleDotDashed className="h-4 w-4 text-blue-500" aria-hidden="true" />
                  ) : (
                    <Circle className="h-4 w-4 text-text-muted" aria-hidden="true" />
                  )}
                  <span className="sr-only">{content}</span>
                </span>
                <span
                  className={`min-w-0 break-words ${todo.status === 'completed' ? 'text-text-muted line-through' : ''}`}
                >
                  {content}
                </span>
              </li>
            )
          })}
        </ul>
      ) : (
        <p className="mt-1 text-xs text-text-muted">{t('tool_activity.todo_empty')}</p>
      )}
    </section>
  )
}

function getToolFailureMessage(output: unknown): string | undefined {
  if (typeof output === 'string') return output.trim() || undefined
  if (!isRecord(output)) return undefined
  return getStringField(output, 'error', 'message', 'reason', 'output')?.trim() || undefined
}

function toolRunLabel(block: ToolBlock): string {
  const state = isSubagentToolName(block.toolName) ? getSubagentLifecycle(block)
    : block.backgroundTiming?.status ?? (block.status === 'unknown' ? 'unknown' : block.status === 'error' ? 'failed'
      : block.status === 'done' ? 'completed' : 'running')
  return i18n.t(`tool_activity.run_${state}`, {
    ns: 'chat',
    name: toolActivityName(block.toolName, block.toolInput),
  })
}

function SubagentToolBlock({ block, summaryLabel, durationStartedAt, durationEndAt }: {
  block: ToolBlock; summaryLabel?: string; durationStartedAt?: number; durationEndAt?: number
}) {
  const { t } = useTranslation('chat')
  const preferences = useInitialConversationPreferences()
  const [expanded, setExpanded] = useState(false)
  const input = block.toolInput ?? {}
  const output = getSubagentOutput(block.toolOutput)
  const shortDescription = [getStringField(input, 'description'), getStringField(input, 'message')]
    .find(value => value?.trim() && !/[\r\n]/.test(value) && value.length <= 80)
  const title =
    summaryLabel ??
    getStringField(input, 'task_name', 'name', 'title') ??
    shortDescription ??
    t('tool_activity.subagent_fallback')
  const lifecycle = getSubagentLifecycle(block)
  const statusLabel = t(`tool_activity.subagent_${lifecycle}`)
  const running = lifecycle === 'running' || lifecycle === 'queued'
  // The launch tool can be done while its child is still running. Never use
  // the launch receipt as the child's end time, even after its final update.
  const end = durationEndAt ?? block.completedAt
  const [launchEnd, setLaunchEnd] = useState(running ? end : undefined)
  if (running && end !== launchEnd) setLaunchEnd(end)
  const previouslyRunning = useRef(running)
  useLayoutEffect(() => {
    if (previouslyRunning.current && !running && preferences.toolsCollapsedByDefault) setExpanded(false)
    previouslyRunning.current = running
  }, [running, preferences.toolsCollapsedByDefault])
  const hasDetail = Boolean(output || Object.keys(input).length)

  return (
    <section
      className="process-activity-group min-w-0 text-sm"
      data-processing-block-id={block.id}
      data-subagent-lifecycle={lifecycle}
      data-testid="subagent-tool-block"
    >
      <button
        type="button"
        data-testid="subagent-tool-toggle"
        disabled={!hasDetail}
        aria-expanded={hasDetail ? expanded : undefined}
        aria-label={`${title} · ${statusLabel}`}
        onClick={() => setExpanded(value => !value)}
        className="process-summary-line flex w-full min-w-0 items-center gap-2 text-left disabled:cursor-default"
      >
        <SubagentLifecycleIcon lifecycle={lifecycle} />
        <span className="process-summary-text min-w-0 flex-1 truncate text-text-secondary">{title}</span>
        {summaryLabel ? <span data-testid="tool-block-duration"
          className="ml-auto min-w-12 shrink-0 pl-2 text-right font-mono text-xs tabular-nums text-text-muted">
          <ToolDurationText
            key={block.backgroundTiming?.runId ?? block.id}
            startedAt={block.backgroundTiming?.startedAtMs ?? durationStartedAt ?? block.createdAt}
            fallbackEndAt={block.backgroundTiming?.completedAtMs ?? (running || end === launchEnd ? undefined : end)}
            isRunning={running}
          />
        </span> : <span
          className={`process-summary-text shrink-0 text-xs ${lifecycle === 'failed' ? 'text-red-500' : 'text-text-muted'}`}
        >
          {statusLabel}
        </span>}
        {hasDetail ? (
          <ChevronDown
            className={`h-3.5 w-3.5 shrink-0 text-text-muted transition-transform ${expanded ? '' : '-rotate-90'}`}
            aria-hidden="true"
          />
        ) : null}
      </button>
      {expanded && hasDetail ? (
        <div
          className="ml-2 mt-2 border-l border-border pl-3 text-text-secondary"
          data-testid="subagent-tool-detail"
        >
          <pre className="mb-2 whitespace-pre-wrap break-words text-xs">{JSON.stringify(input, null, 2)}</pre>
          {output ? <AssistantMarkdown conversationReading content={output} variant="process" /> : null}
        </div>
      ) : null}
    </section>
  )
}

type SubagentLifecycle = 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'interrupted' | 'unknown'

function SubagentLifecycleIcon({ lifecycle }: { lifecycle: SubagentLifecycle }) {
  if (lifecycle === 'paused')
    return <CirclePause className="h-4 w-4 shrink-0 text-text-muted" aria-hidden="true" />
  if (lifecycle === 'queued') {
    return <Hourglass className="h-4 w-4 shrink-0 animate-spin text-blue-500" aria-hidden="true" />
  }
  if (lifecycle === 'running') {
    return (
      <LoaderCircle className="h-4 w-4 shrink-0 animate-spin text-blue-500" aria-hidden="true" />
    )
  }
  if (lifecycle === 'failed') {
    return <AlertCircle className="h-4 w-4 shrink-0 text-red-500" aria-hidden="true" />
  }
  if (lifecycle === 'completed') {
    return <CheckCircle2 className="h-4 w-4 shrink-0 text-green-600" aria-hidden="true" />
  }
  if (lifecycle === 'interrupted') {
    return <CircleStop className="h-4 w-4 shrink-0 text-text-muted" aria-hidden="true" />
  }
  if (lifecycle === 'unknown') {
    return <CircleHelp className="h-4 w-4 shrink-0 text-text-muted" aria-hidden="true" />
  }
  return null
}

function getTodoItems(input: Record<string, unknown> | undefined): TodoItem[] {
  if (!input) return []
  const value = input.TodoList ?? input.todos ?? input.todo_list ?? input.plan
  if (!Array.isArray(value)) return []

  return value.flatMap(item => {
    if (!isRecord(item)) return []
    const content = getStringField(item, 'content', 'step', 'task', 'description')?.trim()
    if (!content) return []
    const rawStatus = getStringField(item, 'status')?.toLowerCase()
    const status: TodoItemState =
      rawStatus === 'completed' || rawStatus === 'done'
        ? 'completed'
        : rawStatus === 'in_progress' || rawStatus === 'in-progress' || rawStatus === 'running'
          ? 'in_progress'
          : 'pending'
    return [
      {
        content,
        status,
        activeForm: getStringField(item, 'activeForm', 'active_form'),
      },
    ]
  })
}

function getSubagentLifecycle(block: ToolBlock): SubagentLifecycle {
  if (block.status === 'unknown') return 'unknown'
  const outputStatus = isRecord(block.toolOutput)
    ? getStringField(block.toolOutput, 'status', 'state')?.toLowerCase()
    : undefined
  if (block.backgroundTiming?.completedAtMs !== undefined) return block.backgroundTiming.status
  if (outputStatus === 'paused') return 'paused'
  if (
    outputStatus === 'interrupted' ||
    outputStatus === 'cancelled' ||
    outputStatus === 'canceled'
  ) {
    return 'interrupted'
  }
  if (block.status === 'error' || outputStatus === 'error' || outputStatus === 'failed') {
    return 'failed'
  }
  if (outputStatus === 'completed' || outputStatus === 'complete' || outputStatus === 'done') {
    return 'completed'
  }
  // Restored history may contain only the original launcher's plain text.
  if (block.backgroundTiming?.status === 'running') return 'running'
  if (block.status === 'done' && outputStatus !== 'running' && outputStatus !== 'queued') {
    return 'completed'
  }
  if (outputStatus === 'queued') return 'queued'
  return 'running'
}

function getSubagentOutput(output: unknown): string | undefined {
  if (typeof output === 'string') return output.trim() || undefined
  if (!isRecord(output)) return undefined
  return getStringField(output, 'output', 'summary', 'result', 'message')?.trim() || undefined
}

function PlanBlockItem({
  block,
  onOpenAssistantPlan,
}: {
  block: Extract<ProcessingBlock, { type: 'plan' }>
  onOpenAssistantPlan?: (request: AssistantPlanOpenRequest) => void
}) {
  if (!block.content.trim()) return null

  const isStreaming = isActiveToolCallStatus(block.status)
  const openPlan = () => {
    onOpenAssistantPlan?.({
      blockId: block.id,
      subtaskId: String(block.subtaskId),
      content: block.content,
    })
  }

  return (
    <div data-processing-block-id={block.id}>
      <AssistantPlanCard content={block.content} isStreaming={isStreaming} onOpenPlan={openPlan} />
    </div>
  )
}

function ProcessFileChangesBlockItem({
  block,
  shimmer,
  fileEditDurations,
  onExpandedChange,
}: {
  block: Extract<ProcessingBlock, { type: 'file_changes' }>
  shimmer: boolean
  fileEditDurations?: FileEditDurationsByBlock
  onExpandedChange?: (expanded: boolean) => void
}) {
  const { t } = useTranslation('chat')
  const summary = block.fileChanges
  const isRunning = isActiveToolCallStatus(block.status)
  const [expandedFilePath, setExpandedFilePath] = useState<string | null>(null)

  useLayoutEffect(() => {
    onExpandedChange?.(expandedFilePath !== null)
  }, [expandedFilePath, onExpandedChange])

  if (!summary.files.length) return null

  return (
    <div
      className="min-w-0 overflow-visible text-sm"
      data-processing-block-id={block.id}
      data-testid="process-file-changes-block"
    >
      <div className="flex min-w-0 flex-col">
        {summary.files.map(file => {
          const previewLines = fileDiffPreviewLines(file, summary)
          const fileExpanded = expandedFilePath === file.path && previewLines.length > 0
          const editDuration = fileEditDurations?.get(block.id)?.get(file.path)
          return (
            <div key={`${file.old_path ?? ''}:${file.path}`} className="min-w-0">
              <button
                type="button"
                disabled={previewLines.length === 0}
                aria-expanded={previewLines.length > 0 ? fileExpanded : undefined}
                onClick={() =>
                  setExpandedFilePath(current => (current === file.path ? null : file.path))
                }
                className="group relative z-10 flex min-h-8 w-full max-w-full items-center gap-1.5 text-text-secondary disabled:cursor-default"
              >
                <FileDiff className="h-4 w-4 shrink-0" strokeWidth={1.7} />
                {isRunning && (
                  <LoaderCircle className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
                )}
                <span
                  className={`min-w-0 truncate ${isRunning || shimmer ? 'tool-activity-shimmer' : ''}`}
                >
                  {fileChangeRowLabel(file, t, isRunning)}
                </span>
                {!file.binary ? (
                  <FileChangeLineStats file={file} isRunning={isRunning} streamId={block.id} />
                ) : null}
                {previewLines.length > 0 ? (
                  <ChevronDown
                    className={`h-3.5 w-3.5 shrink-0 text-text-muted transition-transform group-hover:text-text-secondary ${
                      fileExpanded ? '' : '-rotate-90'
                    }`}
                    strokeWidth={2}
                  />
                ) : null}
                <FileEditDurationText
                  key={editDuration?.id ?? block.id}
                  duration={editDuration}
                  fallbackStartedAt={block.createdAt}
                  fallbackCompletedAt={block.completedAt}
                  isRunning={isRunning}
                />
              </button>
              {fileExpanded ? <InlineDiffPreview file={file} lines={previewLines} /> : null}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export interface FileEditDuration {
  id: string
  startedAt: number
  completedAt?: number
}

export type FileEditDurationsByBlock = ReadonlyMap<string, ReadonlyMap<string, FileEditDuration>>

type FileChangeStatBlock = {
  id: string
  additions: number
  deletions: number
}

type FileChangeStatBlockStyle = CSSProperties & {
  '--file-change-stat-addition-height': string
  '--file-change-stat-deletion-height': string
  '--file-change-stat-blocks-width': string
  '--file-change-stat-x': string
  '--file-change-stat-alpha': string
}

function FileChangeLineStats({
  file,
  isRunning,
  streamId,
}: {
  file: TurnFileChangeItem
  isRunning: boolean
  streamId: string
}) {
  const [statBlocks, setStatBlocks] = useState<FileChangeStatBlock[]>([])
  const previousRef = useRef({
    streamId,
    additions: file.additions,
    deletions: file.deletions,
  })
  const visibleStatBlocks =
    isRunning && statBlocks.length > 0
      ? statBlocks
      : buildStaticFileChangeStatBlocks(file, streamId)

  useEffect(() => {
    const previous = previousRef.current
    if (previous.streamId !== streamId) {
      previousRef.current = {
        streamId,
        additions: file.additions,
        deletions: file.deletions,
      }
      setStatBlocks([])
      return
    }

    const addedDelta = Math.max(0, file.additions - previous.additions)
    const deletedDelta = Math.max(0, file.deletions - previous.deletions)
    previousRef.current = {
      streamId,
      additions: file.additions,
      deletions: file.deletions,
    }

    if (!isRunning || (addedDelta === 0 && deletedDelta === 0)) return

    const now = Date.now()
    setStatBlocks(current =>
      [
        ...current,
        {
          id: `${streamId}:${now}:${addedDelta}:${deletedDelta}`,
          additions: addedDelta,
          deletions: deletedDelta,
        },
      ].slice(-6)
    )
  }, [file.additions, file.deletions, isRunning, streamId])

  return (
    <span
      className="flex shrink-0 items-center gap-2 text-xs font-medium tabular-nums"
      data-testid="file-change-line-stats"
    >
      <span className="inline-flex items-center text-green-600">
        +
        <AnimatedChangeNumber
          key={`${streamId}:additions`}
          value={file.additions}
          deltaPrefix="+"
        />
      </span>
      <span className="inline-flex items-center text-red-500">
        -
        <AnimatedChangeNumber
          key={`${streamId}:deletions`}
          value={file.deletions}
          deltaPrefix="-"
        />
      </span>
      {visibleStatBlocks.length > 0 ? <FileChangeStatBlocks blocks={visibleStatBlocks} /> : null}
    </span>
  )
}

function buildStaticFileChangeStatBlocks(
  file: TurnFileChangeItem,
  streamId: string
): FileChangeStatBlock[] {
  if (file.additions === 0 && file.deletions === 0) return []
  return [
    {
      id: `${streamId}:${file.path}:${file.additions}:${file.deletions}`,
      additions: file.additions,
      deletions: file.deletions,
    },
  ]
}

function AnimatedChangeNumber({ value, deltaPrefix }: { value: number; deltaPrefix: '+' | '-' }) {
  const previousValueRef = useRef(value)
  const [delta, setDelta] = useState(0)
  const [animationId, setAnimationId] = useState(0)

  useEffect(() => {
    if (previousValueRef.current === value) return
    const deltaValue = Math.abs(value - previousValueRef.current)
    previousValueRef.current = value
    setDelta(0)
    const frame = requestAnimationFrame(() => {
      setDelta(deltaValue)
      setAnimationId(current => current + 1)
    })
    const timeout = window.setTimeout(() => setDelta(0), 560)
    return () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(timeout)
    }
  }, [value])

  return (
    <span className="file-change-delta-number">
      <span className="file-change-rolling-viewport">
        <span
          key={`${value}-${animationId}`}
          className={`file-change-rolling-value ${delta > 0 ? 'is-rolling' : ''}`}
        >
          {value}
        </span>
      </span>
      {delta > 0 ? (
        <span key={`${deltaPrefix}${delta}-${value}`} className="file-change-delta-badge">
          {deltaPrefix}
          {delta}
        </span>
      ) : null}
    </span>
  )
}

function FileChangeStatBlocks({ blocks }: { blocks: FileChangeStatBlock[] }) {
  const width = Math.max(6, (blocks.length - 1) * 7 + 6)

  return (
    <span
      className="file-change-stat-blocks"
      aria-hidden="true"
      style={{ '--file-change-stat-blocks-width': `${width}px` } as FileChangeStatBlockStyle}
    >
      {blocks.map((block, index) => {
        const age = blocks.length - index - 1
        const additionHeight = block.additions > 0 ? Math.min(10, 3 + block.additions * 1.6) : 0
        const deletionHeight = block.deletions > 0 ? Math.min(10, 3 + block.deletions * 1.6) : 0
        return (
          <span
            key={block.id}
            className="file-change-stat-block"
            style={
              {
                '--file-change-stat-addition-height': `${additionHeight}px`,
                '--file-change-stat-deletion-height': `${deletionHeight}px`,
                '--file-change-stat-x': `${index * 7}px`,
                '--file-change-stat-alpha': `${Math.max(0.28, 0.96 - age * 0.11)}`,
              } as FileChangeStatBlockStyle
            }
          >
            {block.additions > 0 ? <span className="file-change-stat-segment is-addition" /> : null}
            {block.deletions > 0 ? <span className="file-change-stat-segment is-deletion" /> : null}
          </span>
        )
      })}
    </span>
  )
}

function FileEditDurationText({
  duration,
  fallbackStartedAt,
  fallbackCompletedAt,
  isRunning,
}: {
  duration: FileEditDuration | undefined
  fallbackStartedAt: number
  fallbackCompletedAt: number | undefined
  isRunning: boolean
}) {
  const durationIsRunning = duration ? duration.completedAt === undefined : isRunning
  return <span className="ml-auto shrink-0 pl-2 font-mono text-xs text-text-muted">
    <ToolDurationText startedAt={duration?.startedAt ?? fallbackStartedAt}
      fallbackEndAt={duration?.completedAt ?? fallbackCompletedAt} isRunning={durationIsRunning} />
  </span>
}

function ToolDurationText({ startedAt, fallbackEndAt, isRunning }: {
  startedAt: number; fallbackEndAt?: number; isRunning: boolean
}) {
  const now = useVisibleNow(isRunning, 100)
  const [anchoredStartedAt] = useState(startedAt)
  const wasRunning = useRef(isRunning)
  const [completedAt, setCompletedAt] = useState<number | null>(null)

  useEffect(() => {
    if (wasRunning.current && !isRunning) setCompletedAt(Date.now())
    wasRunning.current = isRunning
  }, [isRunning])

  if (!Number.isFinite(anchoredStartedAt) || anchoredStartedAt <= 0) return ''
  const endedAt = isRunning ? now : (fallbackEndAt ?? completedAt ?? anchoredStartedAt)
  if (!isRunning && completedAt === null && fallbackEndAt === undefined) return ''
  return `${(Math.max(0, endedAt - anchoredStartedAt) / 1000).toFixed(1)}s`
}

function fileChangeRowLabel(
  file: TurnFileChangeItem,
  t: ReturnType<typeof useTranslation>['t'],
  isRunning = false
): string {
  const filename = basename(file.path)
  if (isRunning) {
    if (file.change_type === 'created') return t('file_changes.creating_file', { filename })
    if (file.change_type === 'deleted') return t('file_changes.deleting_file', { filename })
    if (file.change_type === 'renamed') return t('file_changes.renaming_file', { filename })
    return t('file_changes.editing_file', { filename })
  }
  switch (file.change_type) {
    case 'created':
      return t('tool_activity.created_file', { filename })
    case 'deleted':
      return t('tool_activity.deleted_file', { filename })
    case 'renamed':
      return t('tool_activity.renamed_file', { filename })
    case 'modified':
    default:
      return t('tool_activity.edited_file', { filename })
  }
}

function InlineDiffPreview({
  file,
  lines,
}: {
  file: TurnFileChangeItem
  lines: DiffPreviewLine[]
}) {
  const { t } = useTranslation('chat')
  const previewRef = useLockedMessageContentVisibility()
  const [copied, setCopied] = useState(false)
  const visibleLines = lines.slice(0, INLINE_DIFF_MAX_LINES)
  const truncated = lines.length > INLINE_DIFF_MAX_LINES
  const copyText = formatDiffPreviewCopyText(visibleLines, truncated)

  const handleCopy = async () => {
    await copyCodeText(copyText)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }

  return (
    <div
      ref={previewRef}
      className="mt-2 max-h-[16rem] min-w-0 select-text overflow-auto overscroll-contain rounded-lg border border-border bg-surface font-mono text-xs leading-[18px]"
      data-testid="process-file-change-diff"
      data-message-content-visibility-lock="true"
      onClick={event => event.stopPropagation()}
    >
      <div
        data-testid="process-file-change-diff-header"
        className="sticky top-0 z-10 flex h-8 items-center justify-between gap-2 border-b border-border bg-surface px-3 font-sans text-xs text-text-secondary"
      >
        <span
          data-testid="process-file-change-diff-header-content"
          className="flex min-w-0 flex-1 items-center gap-2"
        >
          <span className="min-w-0 truncate">{basename(file.path)}</span>
          <span
            data-testid="process-file-change-diff-stats"
            className="flex shrink-0 items-center gap-1.5 font-medium"
          >
            <span className="text-green-600">+{file.additions}</span>
            <span className="text-red-500">-{file.deletions}</span>
          </span>
        </span>
        <button
          type="button"
          data-testid="copy-process-file-change-diff-button"
          aria-label={t('file_changes.copy_code')}
          title={t('file_changes.copy_code')}
          onClick={event => {
            event.stopPropagation()
            void handleCopy()
          }}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-muted hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          {copied ? (
            <CopyCheck
              className="h-3.5 w-3.5"
              strokeWidth={2}
              data-testid="process-file-change-diff-copy-success-icon"
            />
          ) : (
            <Copy
              className="h-3.5 w-3.5"
              strokeWidth={2}
              data-testid="process-file-change-diff-copy-icon"
            />
          )}
        </button>
      </div>
      <div className="py-1">
        {visibleLines.map(line => (
          <div
            key={line.key}
            className={[
              'grid min-w-max grid-cols-[3.25rem_max-content]',
              line.type === 'addition'
                ? 'border-l-4 border-green-500 bg-green-500/10'
                : line.type === 'deletion'
                  ? 'border-l-4 border-red-500 bg-red-500/10'
                  : line.type === 'separator'
                    ? 'border-l-4 border-transparent bg-muted/60'
                    : 'border-l-4 border-transparent',
            ].join(' ')}
          >
            <span
              className={[
                'select-none px-3 text-right',
                line.type === 'addition'
                  ? 'text-green-600'
                  : line.type === 'deletion'
                    ? 'text-red-500'
                    : 'text-text-muted',
              ].join(' ')}
            >
              {line.lineNumber ?? ''}
            </span>
            <span className="pr-4 whitespace-pre text-text-primary">{line.content || ' '}</span>
          </div>
        ))}
        {truncated ? <div className="px-3 py-1 text-xs text-text-muted">...</div> : null}
      </div>
    </div>
  )
}

function useLockedMessageContentVisibility() {
  const previewRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const article = previewRef.current?.closest<HTMLElement>('[data-message-id]')
    if (!article) return

    const previousContentVisibility = article.style.contentVisibility
    article.style.contentVisibility = 'visible'

    return () => {
      article.style.contentVisibility = previousContentVisibility
    }
  }, [])

  return previewRef
}

interface DiffPreviewLine {
  key: string
  type: 'addition' | 'deletion' | 'context' | 'separator'
  lineNumber?: number
  content: string
}

function formatDiffPreviewCopyText(lines: DiffPreviewLine[], truncated: boolean): string {
  const formatted = lines.map(line => {
    if (line.type === 'separator') return ''
    if (line.type === 'addition') return `+${line.content}`
    if (line.type === 'deletion') return `-${line.content}`
    return ` ${line.content}`
  })

  if (truncated) formatted.push('...')
  return formatted.join('\n')
}

async function copyCodeText(text: string) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }

  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  document.execCommand('copy')
  document.body.removeChild(textarea)
}

function fileDiffPreviewLines(
  file: TurnFileChangeItem,
  summary: TurnFileChangesSummary
): DiffPreviewLine[] {
  if (file.binary || !summary.diff?.trim()) return []
  const sectionLines = fileDiffLines(file, summary)
  return parseDiffPreviewLines(sectionLines)
}

function fileDiffLines(file: TurnFileChangeItem, summary: TurnFileChangesSummary): string[] {
  const diff = summary.diff?.trimEnd()
  if (!diff) return []

  const sections = parseUnifiedDiff(diff)
  if (sections.length === 0) {
    return summary.files.length === 1 ? diff.split('\n') : []
  }

  const section = sections.find(
    item =>
      pathsMatch(item.path, file.path) ||
      (file.old_path ? pathsMatch(item.oldPath, file.old_path) : false)
  )
  return section?.lines ?? []
}

function pathsMatch(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false
  return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`)
}

function parseDiffPreviewLines(lines: string[]): DiffPreviewLine[] {
  const previewLines: DiffPreviewLine[] = []
  let oldLine: number | undefined
  let newLine: number | undefined
  let seenHunk = false

  lines.forEach((rawLine, index) => {
    if (
      rawLine.startsWith('diff --git') ||
      rawLine.startsWith('---') ||
      rawLine.startsWith('+++') ||
      rawLine.startsWith('index ')
    ) {
      return
    }

    const hunk = rawLine.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
    if (hunk) {
      if (seenHunk && previewLines.length > 0) {
        previewLines.push({
          key: `separator-${index}`,
          type: 'separator',
          content: '',
        })
      }
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      seenHunk = true
      return
    }

    if (!seenHunk && !rawLine.startsWith('+') && !rawLine.startsWith('-')) return

    const prefix = rawLine[0]
    if (prefix === '+') {
      previewLines.push({
        key: `addition-${index}`,
        type: 'addition',
        lineNumber: newLine,
        content: rawLine.slice(1),
      })
      if (newLine !== undefined) newLine += 1
      return
    }
    if (prefix === '-') {
      previewLines.push({
        key: `deletion-${index}`,
        type: 'deletion',
        lineNumber: oldLine,
        content: rawLine.slice(1),
      })
      if (oldLine !== undefined) oldLine += 1
      return
    }

    previewLines.push({
      key: `context-${index}`,
      type: 'context',
      lineNumber: newLine ?? oldLine,
      content: prefix === ' ' ? rawLine.slice(1) : rawLine,
    })
    if (oldLine !== undefined) oldLine += 1
    if (newLine !== undefined) newLine += 1
  })

  return previewLines
}

function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path
}

function ThinkingBlockItem({
  block,
  isRunning,
  onOpenWorkspaceFile,
}: {
  block: Extract<ProcessingBlock, { type: 'thinking' }>
  isRunning: boolean
  onOpenWorkspaceFile?: (path: string, options?: WorkspaceFileOpenOptions) => void
}) {
  const { t } = useTranslation('chat')
  const preferences = useInitialConversationPreferences()
  const defaultExpanded = !preferences.thinkingCollapsedByDefault
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null)
  const expanded = userExpanded ?? defaultExpanded

  if (!block.content) return null

  if (isRunning) {
    const preview = buildBlockPreview(block.content)

    return (
      <div className="min-w-0 overflow-x-hidden text-sm" data-processing-block-id={block.id}>
        <div
          className="flex max-w-full items-center gap-1.5 text-text-secondary"
          role="status"
          aria-live="polite"
          data-testid="thinking-live-preview"
        >
          <Brain className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="shrink-0">{t('thinking.running')}</span>
          <ThinkingElapsedTime startedAt={block.createdAt} completedAt={block.completedAt} running={isRunning} />
          <span className="shrink-0 text-text-muted">·</span>
          <span className="min-w-0 truncate text-text-muted">
            {preview || t('thinking.updating')}
          </span>
        </div>
      </div>
    )
  }

  const charCount = block.content.length
  const detailId = `${block.id}-thinking-detail`

  return (
    <div className="min-w-0 overflow-x-hidden text-sm" data-processing-block-id={block.id}>
      <button
        type="button"
        data-testid="thinking-toggle-button"
        aria-expanded={expanded}
        aria-controls={detailId}
        onClick={() => setUserExpanded(value => !(value ?? defaultExpanded))}
        className="flex max-w-full items-center gap-1.5 text-text-muted hover:text-text-secondary"
      >
        <Brain className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">
          {t('thinking.completed')} · {charCount} {t('thinking.chars')}
        </span>
        <ThinkingElapsedTime startedAt={block.createdAt} completedAt={block.completedAt} running={isRunning} />
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 transition-transform ${expanded ? '' : '-rotate-90'}`}
          strokeWidth={2}
        />
      </button>
      {expanded && (
        <div
          id={detailId}
          className="mt-2 min-w-0 overflow-x-hidden border-l border-border pl-4"
          data-testid="thinking-detail"
        >
          <AssistantMarkdown conversationReading
            content={block.content}
            variant="process"
            onOpenFile={onOpenWorkspaceFile}
          />
        </div>
      )}
    </div>
  )
}

function ProcessTextBlockItem({
  block,
  isRunning,
  onOpenWorkspaceFile,
}: {
  block: Extract<ProcessingBlock, { type: 'text' }>
  isRunning: boolean
  onOpenWorkspaceFile?: (path: string, options?: WorkspaceFileOpenOptions) => void
}) {
  const { t } = useTranslation('chat')

  if (!block.content) return null

  return (
    <div
      className="min-w-0 overflow-x-hidden text-sm text-text-secondary"
      data-processing-block-id={block.id}
      role={isRunning ? 'status' : undefined}
      aria-live={isRunning ? 'polite' : undefined}
      aria-label={isRunning ? t('process_text.running') : undefined}
      data-testid="process-text-block"
    >
      <div className="min-w-0">
        <AssistantMarkdown conversationReading
          content={block.content}
          isStreaming={isRunning}
          variant="process"
          onOpenFile={onOpenWorkspaceFile}
        />
      </div>
    </div>
  )
}

type GenericToolLabels = {
  waitRunning: string
  waitDone: string
  waitError: string
  callRunning: (name: string) => string
  callDone: (name: string) => string
  callError: (name: string) => string
  fileCount: (count: number) => string
  fileFallback: string
  searchRunning: string
  searchDone: string
  searchError: string
  imageView: (filename: string) => string
  imageViewFallback: string
}

function getBlockLabel(
  block: ToolBlock,
  genericLabels: GenericToolLabels,
  entry?: ToolCatalogEntry
): { icon: React.ReactNode; label: string } {
  if (block.status === 'unknown')
    return {
      icon: <Wrench className="h-4 w-4" strokeWidth={1.7} />,
      label: `${i18n.t(block.rawStatus === 'result_unrecorded' ? 'toolStatus.resultUnrecorded' : 'toolStatus.unknown', { ns: 'chat' })}: ${toolBlockDisplayName(block.toolName, entry)}`,
    }
  const name = block.toolName.toLowerCase()
  const prefix = getToolStatusPrefix(block)

  if (isCommandToolName(name)) {
    const activityKind = getToolActivityKind(block)
    if (activityKind === 'file') {
      const paths = getToolActivityFilePaths(block)
      const target =
        paths.length === 1
          ? basename(paths[0])
          : paths.length > 1
            ? genericLabels.fileCount(paths.length)
            : genericLabels.fileFallback
      return { icon: <FileIcon />, label: `${prefix.read} ${target}` }
    }
    if (activityKind === 'search') {
      const action =
        block.status === 'error'
          ? genericLabels.searchError
          : block.status === 'done'
            ? genericLabels.searchDone
            : genericLabels.searchRunning
      return {
        icon: <Search className="h-4 w-4" strokeWidth={1.7} />,
        label: action,
      }
    }
    const command = getInputField(block, 'command', 'cmd', 'commandLine')
    const shortCmd = command ? truncate(command.split('\n')[0], 40) : toolActivityName(block.toolName)
    return { icon: <TerminalIcon />, label: `${prefix.running} ${shortCmd}` }
  }
  if (isFileCreateToolName(name)) {
    return { icon: <FilePlus2 aria-hidden="true" className="h-4 w-4" strokeWidth={1.7} />, label: getFileToolLabel(prefix.create, block, 'create') }
  }
  if (isFileEditToolName(name)) {
    return { icon: <EditIcon />, label: getFileToolLabel(prefix.edit, block, 'edit') }
  }
  if (isFileReadToolName(name)) {
    return { icon: <FileIcon />, label: getFileToolLabel(prefix.read, block, 'read') }
  }
  if (isWebSearchToolName(name)) {
    return {
      icon: <Search className="h-4 w-4" strokeWidth={1.7} />,
      label: prefix.webSearch,
    }
  }
  if (isWebFetchToolName(name)) {
    return { icon: <FileInput aria-hidden="true" className="h-4 w-4" strokeWidth={1.7} />, label: prefix.webFetch }
  }
  if (isImageViewToolName(name)) {
    const path = getInputField(block, 'path', 'file_path', 'filePath')
    return {
      icon: <Image aria-hidden="true" className="h-4 w-4" strokeWidth={1.7} />,
      label: path ? genericLabels.imageView(basename(path)) : genericLabels.imageViewFallback,
    }
  }
  if (isGuidanceToolName(name)) {
    return { icon: <ScrollText aria-hidden="true" className="h-4 w-4" strokeWidth={1.7} />, label: prefix.guidance }
  }
  if (isKnowledgeServerToolName(block.toolName)) {
    const summary = knowledgeServerSummary(
      (key, options) => String(i18n.t(key, options)),
      block.status === 'error' ? 'error' : block.status === 'done' ? 'done' : 'running',
      block.toolInput,
      block.toolOutput
    )
    if (summary) return { icon: <DatabaseSearch aria-hidden="true" className="h-4 w-4" strokeWidth={1.7} />, label: summary }
  }

  return getGenericToolLabel(block, genericLabels, entry)
}

function toolBlockDisplayName(name: string, entry?: ToolCatalogEntry): string {
  if (isKnowledgeServerToolName(name)) return i18n.t('session.entry', { ns: 'knowledgeHub' })
  const label = toolActivityName(name)
  return label === name ? (entry?.displayName ?? toolDisplayName(name)) : label
}

function getGenericToolLabel(
  block: ToolBlock,
  labels: GenericToolLabels,
  entry?: ToolCatalogEntry
): { icon: React.ReactNode; label: string } {
  const deferredName =
    block.toolName === 'tool_execute' && typeof block.toolInput?.tool_name === 'string'
      ? toolBlockDisplayName(block.toolInput.tool_name)
      : undefined
  const name =
    deferredName ??
    (block.toolName === 'show_widget'
      ? i18n.t('widgets.title', { ns: 'chat' })
      : block.toolName === 'tool_search'
        ? i18n.t('toolSearch.title', { ns: 'chat' })
        : block.toolName === 'tool_execute'
          ? i18n.t('toolSearch.executeTitle', { ns: 'chat' })
          : toolBlockDisplayName(block.toolName, entry))
  const normalizedName = name.toLowerCase()

  if (!entry && normalizedName.includes('wait')) {
    const label =
      block.status === 'error'
        ? labels.waitError
        : block.status === 'done'
          ? labels.waitDone
          : labels.waitRunning
    return {
      icon: <Clock3 className="h-4 w-4" strokeWidth={1.7} />,
      label,
    }
  }

  const label =
    block.status === 'error'
      ? labels.callError(name)
      : block.status === 'done'
        ? labels.callDone(name)
        : labels.callRunning(name)
  return {
    icon: entry ? (
      <ToolCatalogIcon entry={entry} />
    ) : (
      <Wrench className="h-4 w-4" strokeWidth={1.7} />
    ),
    label,
  }
}

function getFileToolLabel(prefix: string, block: ToolBlock, action: string): string {
  const filePaths = getFileInputPaths(block)
  if (filePaths.length === 1) return `${prefix} ${basename(filePaths[0])}`
  if (filePaths.length > 1)
    return `${prefix} ${i18n.t('toolStatus.fileCount', { ns: 'chat', count: filePaths.length })}`
  return fileToolFallbackLabel(block.status, action)
}

function fileToolFallbackLabel(status: ToolBlock['status'], action: string): string {
  const state = status === 'error' ? 'error' : status === 'done' ? 'done' : 'running'
  return i18n.t(`toolStatus.file_${action}_${state}`, { ns: 'chat' })
}

function getToolStatusPrefix(block: ToolBlock) {
  const state = block.status === 'error' ? 'error' : block.status === 'done' ? 'done' : 'running'
  return {
    running: i18n.t(`toolStatus.command_${state}`, { ns: 'chat' }),
    create: i18n.t(`toolStatus.create_${state}`, { ns: 'chat' }),
    edit: i18n.t(`toolStatus.edit_${state}`, { ns: 'chat' }),
    read: i18n.t(`toolStatus.read_${state}`, { ns: 'chat' }),
    webSearch: i18n.t(`toolStatus.webSearch_${state}`, { ns: 'chat' }),
    webFetch: i18n.t(`toolStatus.webFetch_${state}`, { ns: 'chat' }),
    guidance: i18n.t(`toolStatus.guidance_${state}`, { ns: 'chat' }),
    generic: i18n.t(`toolStatus.generic_${state}`, { ns: 'chat' }),
  }
}

function TerminalIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={1.5}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M6.75 7.5l3 2.25-3 2.25m4.5 0h3M4.5 19.5h15a1.5 1.5 0 001.5-1.5V6a1.5 1.5 0 00-1.5-1.5h-15A1.5 1.5 0 003 6v12a1.5 1.5 0 001.5 1.5z"
      />
    </svg>
  )
}

function FileIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={1.5}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z"
      />
    </svg>
  )
}

function EditIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={1.5}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L10.582 16.07a4.5 4.5 0 01-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 011.13-1.897l8.932-8.931z"
      />
    </svg>
  )
}

function renderBlockDetail(
  block: ToolBlock,
  options: {
    onLoadFullTranscript?: () => Promise<void> | void
    loadingFullTranscript?: boolean
    includeRaw?: boolean
  }
) {
  const name = block.toolName.toLowerCase()
  if (hasToolImageObservations(block.toolOutput))
    return <ToolImageObservations output={block.toolOutput} toolName={block.toolName} />

  if (isCommandToolName(name)) {
    return <BashBlockDetail block={block} {...options} />
  }
  if (isFileCreateToolName(name)) {
    return <FileWriteDetail block={block} />
  }
  if (isFileEditToolName(name)) {
    return <FileEditDetail block={block} />
  }
  if (isWebSearchToolName(name)) {
    return <><WebSearchBlockDetail block={block} />{block.status === 'error' || options.includeRaw ? <NativeWebToolOutput block={block} /> : null}</>
  }
  if (isWebFetchToolName(name)) return <NativeWebToolOutput block={block} />
  if (isImageViewToolName(name)) {
    return <ImageViewBlockDetail block={block} />
  }
  if (isGuidanceToolName(name)) {
    return null
  }
  if (isKnowledgeServerToolName(block.toolName)) {
    const result = parseKnowledgeServerResult(block.toolOutput)
    if (result) return <KnowledgeServerResultDetail result={result} />
  }

  return options.includeRaw ? <div className="min-w-0 space-y-2">
    {block.toolInput !== undefined ? <pre className="overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(block.toolInput, null, 2)}</pre> : null}
    {block.toolOutput !== undefined ? <pre className="overflow-auto whitespace-pre-wrap break-words text-xs">{typeof block.toolOutput === 'string' ? block.toolOutput : JSON.stringify(block.toolOutput, null, 2)}</pre> : null}
  </div> : null
}

function hasBlockDetail(block: ToolBlock): boolean {
  if (hasToolImageObservations(block.toolOutput)) return true
  const name = block.toolName.toLowerCase()
  return (
    isCommandToolName(name) ||
    isFileCreateToolName(name) ||
    isFileEditToolName(name) ||
    isWebSearchToolName(name) ||
    isWebFetchToolName(name) ||
    isImageViewToolName(name) ||
    (isKnowledgeServerToolName(block.toolName) &&
      parseKnowledgeServerResult(block.toolOutput) !== null)
  )
}

function ImageViewBlockDetail({ block }: { block: ToolBlock }) {
  const { t } = useTranslation('chat')
  const source = getImageViewSource(block)
  const resolvedSource = source ? resolveDirectMarkdownImageSrc(source) : null

  if (!resolvedSource) return null

  return (
    <div
      className="min-w-0 overflow-hidden rounded-lg border border-border bg-surface"
      data-testid="image-view-block-detail"
    >
      <img
        src={resolvedSource}
        alt={t('tool_activity.image_preview_alt')}
        className="max-h-96 w-full object-contain"
        data-testid="image-view-preview"
      />
    </div>
  )
}

function getImageViewSource(block: ToolBlock): string | undefined {
  const output = block.toolOutput
  if (typeof output === 'string' && isImageSource(output)) return output
  if (isRecord(output)) {
    const directSource = getStringField(output, 'image_url', 'imageUrl', 'url', 'path')
    if (directSource && isImageSource(directSource)) return directSource

    const nestedImageUrl = output.image_url
    if (isRecord(nestedImageUrl)) {
      const nestedSource = getStringField(nestedImageUrl, 'url')
      if (nestedSource && isImageSource(nestedSource)) return nestedSource
    }
  }

  return getInputField(block, 'path', 'file_path', 'filePath')
}

function isImageSource(value: string): boolean {
  const source = value.trim()
  return (
    source.startsWith('data:image/') ||
    source.startsWith('blob:') ||
    source.startsWith('file://') ||
    /^https?:\/\//i.test(source) ||
    /^asset:/i.test(source) ||
    source.startsWith('/') ||
    /^[a-zA-Z]:[\\/]/.test(source)
  )
}

function WebSearchBlockDetail({ block }: { block: ToolBlock }) {
  const items = getWebSearchActivityItems([block])

  if (items.length === 0) return null

  return (
    <div data-testid="web-search-block-detail">
      <WebSearchActivityRows items={items} />
    </div>
  )
}

function getWorkspaceFilePath(block: ToolBlock): string | undefined {
  const name = block.toolName.toLowerCase()
  if (!isFileReadToolName(name) && !isFileCreateToolName(name) && !isFileEditToolName(name)) {
    return undefined
  }
  return getFileInputPath(block)
}

function BashBlockDetail({
  block,
  onLoadFullTranscript,
  loadingFullTranscript = false,
}: {
  block: ToolBlock
  onLoadFullTranscript?: () => Promise<void> | void
  loadingFullTranscript?: boolean
}) {
  const command = getInputField(block, 'command', 'cmd', 'commandLine')
  const cwd = getInputField(block, 'cwd', 'workdir', 'workingDirectory')
  const output = block.toolOutput
  const rawOutputText = useMemo(
    () => (typeof output === 'string' ? output : output ? JSON.stringify(output, null, 2) : ''),
    [output]
  )
  const { t } = useTranslation('chat')
  const outputText = useMemo(() => terminalOutputToText(rawOutputText), [rawOutputText])
  const outputRef = useRef<HTMLPreElement>(null)
  const isDone = block.status === 'done'
  const isError = block.status === 'error'
  const [copied, setCopied] = useState(false)

  useLayoutEffect(() => {
    const outputElement = outputRef.current
    if (outputElement) outputElement.scrollTop = outputElement.scrollHeight
  }, [outputText])

  const handleCopy = () => {
    void navigator.clipboard.writeText(command ?? '')
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  return (
    <div className="min-w-0 overflow-x-hidden rounded-lg bg-code-bg px-4 py-3">
      <div className="mb-2 flex items-center justify-between">
        <span className="text-xs text-text-muted">Shell</span>
        <button
          type="button"
          onClick={handleCopy}
          className="p-0.5 text-text-muted hover:text-text-secondary"
        >
          {copied ? (
            <svg
              className="h-3.5 w-3.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
            </svg>
          ) : (
            <svg
              className="h-3.5 w-3.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"
              />
            </svg>
          )}
        </button>
      </div>
      {command && (
        <div className="overflow-x-auto font-mono text-xs leading-5 text-text-primary">
          <span className="text-text-muted">$ </span>
          {command}
        </div>
      )}
      {cwd && (
        <div className="mt-1 min-w-0 truncate font-mono text-xs text-text-muted" title={cwd}>
          cwd: {cwd}
        </div>
      )}
      {outputText && (
        <>
          {block.toolOutputTruncated ? (
            <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-border bg-surface px-2 py-1 text-xs text-text-muted">
              <span>
                {typeof block.toolOutputOriginalChars === 'number'
                  ? t('toolStatus.unloadedChars', { count: block.toolOutputOriginalChars })
                  : typeof block.toolOutputOriginalBytes === 'number'
                    ? t('toolStatus.unloadedBytes', { count: block.toolOutputOriginalBytes })
                    : t('toolStatus.unloaded')}
              </span>
              {onLoadFullTranscript ? (
                <button
                  type="button"
                  data-testid="load-full-runtime-transcript-button"
                  onClick={() => void onLoadFullTranscript()}
                  disabled={loadingFullTranscript}
                  className="h-8 rounded border border-border bg-base px-2 text-xs font-medium text-text-secondary hover:bg-muted disabled:cursor-wait disabled:opacity-60"
                >
                  {t(loadingFullTranscript ? 'toolStatus.loadingFull' : 'toolStatus.loadFull')}
                </button>
              ) : null}
            </div>
          ) : null}
          <pre
            ref={outputRef}
            className="mt-1 max-h-48 max-w-full overflow-auto font-mono text-xs leading-5 text-text-secondary"
            data-testid="shell-tool-output"
          >
            {outputText}
          </pre>
        </>
      )}
      {(isDone || isError) && (
        <div className="mt-2 flex justify-end">
          {isDone && (
            <span className="flex items-center gap-1 text-xs text-text-muted">
              <svg
                className="h-3 w-3"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
              </svg>
              {t('toolStatus.succeeded')}
            </span>
          )}
          {isError && <span className="text-xs text-red-500">{t('toolStatus.failed')}</span>}
        </div>
      )}
    </div>
  )
}

function FileWriteDetail({ block }: { block: ToolBlock }) {
  const filePaths = getFileInputPaths(block)
  const content = getInputField(block, 'content', 'file_text', 'fileText')
  return (
    <div className="min-w-0 space-y-1 overflow-x-hidden">
      {filePaths.map(filePath => (
        <p key={filePath} className="break-words text-xs text-text-muted">
          {filePath}
        </p>
      ))}
      {content && (
        <pre className="max-h-40 max-w-full overflow-auto rounded-lg bg-code-bg px-3 py-2 text-xs leading-5 text-text-primary">
          {content.length > 500 ? content.substring(0, 500) + '...' : content}
        </pre>
      )}
    </div>
  )
}

function FileEditDetail({ block }: { block: ToolBlock }) {
  const filePaths = getFileInputPaths(block)
  const previews = getEditPreviews(block)
  return (
    <div className="min-w-0 space-y-1 overflow-x-hidden">
      {filePaths.map(filePath => (
        <p key={filePath} className="break-words text-xs text-text-muted">
          {filePath}
        </p>
      ))}
      {previews.map((preview, index) => (
        <div
          key={`${index}:${preview.oldText ?? ''}:${preview.newText ?? ''}`}
          className="space-y-1"
        >
          {preview.oldText && (
            <pre className="max-h-24 max-w-full overflow-auto rounded-lg bg-red-50 px-3 py-2 text-xs leading-5 text-red-700">
              {truncate(preview.oldText, 300)}
            </pre>
          )}
          {preview.newText && (
            <pre className="max-h-24 max-w-full overflow-auto rounded-lg bg-green-50 px-3 py-2 text-xs leading-5 text-green-700">
              {truncate(preview.newText, 300)}
            </pre>
          )}
        </div>
      ))}
    </div>
  )
}

function getEditPreviews(block: ToolBlock): Array<{ oldText?: string; newText?: string }> {
  const directOldText = getInputField(block, 'old_string', 'old_str', 'oldString')
  const directNewText = getInputField(block, 'new_string', 'new_str', 'newString', 'new_source')
  if (directOldText || directNewText) {
    return [{ oldText: directOldText, newText: directNewText }]
  }

  const edits = block.toolInput?.edits
  if (!Array.isArray(edits)) return []

  return edits.flatMap(edit => {
    if (!isRecord(edit)) return []
    const oldText = getStringField(edit, 'old_string', 'old_str', 'oldString')
    const newText = getStringField(edit, 'new_string', 'new_str', 'newString')
    return oldText || newText ? [{ oldText, newText }] : []
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getStringField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') return value
  }
  return undefined
}

function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str
  return str.substring(0, maxLen) + '...'
}

function buildBlockPreview(content: string): string {
  const normalized = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[#>*_[\]()-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!normalized) return ''

  const segments = normalized
    .split(/[。！？!?]+|\.(?=\s|$)/)
    .map(segment => segment.trim())
    .filter(Boolean)
  const preview = segments[segments.length - 1] ?? normalized

  return truncate(preview, THINKING_PREVIEW_MAX_LENGTH)
}
