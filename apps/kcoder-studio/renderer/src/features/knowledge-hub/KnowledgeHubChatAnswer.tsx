import { useMemo, useState, type ReactNode } from 'react'
import { AlertTriangle, Loader2 } from 'lucide-react'
import { AssistantMarkdown } from '@/components/chat/AssistantMarkdown'
import { AssistantThinkingDetails } from '@/components/chat/AssistantThinkingDetails'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type {
  KnowledgeHubChatFailure,
  KnowledgeHubChatFinishReason,
  KnowledgeHubChatReference,
  KnowledgeHubChatStage,
} from '@/kcoder/knowledgeHubApi'
import { CitationSnapshot, KnowledgeServerCitationChip } from './KnowledgeServerCitations'
import { KnowledgeServerCitationsContext } from './knowledgeServerCitationIndex'
import { KnowledgeServerTargetContext } from './knowledgeHubOpenRequest'
import { citationSnapshotsOf, linkAnswerCitations } from './knowledgeHubChatLogic'
import { KnowledgeCitationSummary } from './KnowledgeCitationSummary'
import { projectKnowledgeQaCitations } from '../../../../shared/knowledgeCitationCounts'
import type { KnowledgeHubChatDiagnostics } from '../../../../shared/knowledgeHubChatStore'
import type { CitationUnavailableReason } from './knowledgeServerTool'

/** A question bubble, right-aligned like the conversation transcript. */
export function KnowledgeHubChatQuestion({ text }: { text: string }) {
  return (
    <div className="flex justify-end" data-testid="knowledge-hub-chat-question">
      <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-surface px-3.5 py-2 text-chat text-text-primary">
        {text}
      </p>
    </div>
  )
}

export interface KnowledgeHubChatAnswerView {
  answer: string
  thinking: string
  references: KnowledgeHubChatReference[]
  diagnostics?: KnowledgeHubChatDiagnostics
  /** `streaming` while events still arrive; `pending` before the first event. */
  phase: 'pending' | 'streaming' | 'done'
  stage: KnowledgeHubChatStage | null
  finishReason: KnowledgeHubChatFinishReason | null
  serverError: KnowledgeHubChatFailure | null
  thinkingStartedAt?: number | null
  thinkingCompletedAt?: number | null
}

/**
 * One answer: collapsed reasoning, Markdown with numbered citation chips, the source list
 * and the outcome notes. Citation chips resolve through the target and open the cited chunk.
 */
export function KnowledgeHubChatAnswer({
  serverId,
  view,
  footer,
  referencesSettled = true,
}: {
  serverId: string
  view: KnowledgeHubChatAnswerView
  footer?: ReactNode
  referencesSettled?: boolean
}) {
  const { t } = useTranslation('knowledgeHub')
  const snapshots = useMemo(() => citationSnapshotsOf(view.references), [view.references])
  const content = useMemo(
    () => linkAnswerCitations(view.answer, view.references),
    [view.answer, view.references]
  )
  const streaming = view.phase !== 'done'
  const cited = useMemo(
    () => projectKnowledgeQaCitations(view.answer, view.references),
    [view.answer, view.references]
  )
  const showProgress = streaming && (view.phase === 'pending' || !view.answer)
  return (
    <KnowledgeServerTargetContext.Provider value={serverId}>
      <KnowledgeServerCitationsContext.Provider value={snapshots}>
        <article
          className="min-w-0 space-y-2"
          data-testid="knowledge-hub-chat-answer"
          data-phase={view.phase}
          aria-busy={streaming || undefined}
        >
          {view.thinking.trim() && (
            <AssistantThinkingDetails
              content={view.thinking}
              running={streaming && !view.answer}
              startedAt={view.thinkingStartedAt ?? undefined}
              completedAt={view.thinkingCompletedAt ?? undefined}
              collapsedByDefault
            />
          )}
          {showProgress && (
            <p
              role="status"
              className="flex items-center gap-2 text-sm text-text-secondary"
              data-testid="knowledge-hub-chat-progress"
            >
              <Loader2
                aria-hidden="true"
                className="size-4 animate-spin motion-reduce:animate-none"
              />
              {t(
                `chat.stage.${view.phase === 'pending' && !view.stage ? 'starting' : (view.stage ?? 'unknown')}`
              )}
            </p>
          )}
          {view.answer && (
            <div className="min-w-0 text-chat" data-testid="knowledge-hub-chat-answer-text">
              <AssistantMarkdown
                content={content}
                isStreaming={streaming}
                historical={!streaming}
              />
            </div>
          )}
          {cited.references.length > 0 && <ReferenceChips references={cited.references} />}
          {view.diagnostics && <AnswerDiagnostics diagnostics={view.diagnostics} />}
          <AnswerOutcome view={view} />
          {footer}
          {!streaming && referencesSettled && <KnowledgeCitationSummary counts={cited.counts} />}
        </article>
      </KnowledgeServerCitationsContext.Provider>
    </KnowledgeServerTargetContext.Provider>
  )
}

function AnswerDiagnostics({ diagnostics }: { diagnostics: KnowledgeHubChatDiagnostics }) {
  const { t } = useTranslation('knowledgeHub')
  const rerankFallback = ['model_error', 'model_unavailable', 'no_model'].includes(diagnostics.rerankOutcome ?? '')
  if (!rerankFallback && !diagnostics.vectorSkipped) return null
  return (
    <div className="space-y-1 text-xs text-text-muted" data-testid="knowledge-hub-chat-diagnostics">
      {rerankFallback && <p>{t('chat.rerankFallback')}</p>}
      {diagnostics.vectorSkipped && <p>{t('chat.vectorSkipped')}</p>}
    </div>
  )
}

function AnswerOutcome({ view }: { view: KnowledgeHubChatAnswerView }) {
  const { t } = useTranslation('knowledgeHub')
  if (view.phase !== 'done') return null
  const note =
    view.finishReason === 'noMatch'
      ? t('chat.noMatch')
      : view.finishReason === 'cancelled'
        ? t('chat.cancelled')
        : view.finishReason === 'length'
          ? t('chat.truncated')
          : null
  return (
    <>
      {note && (
        <p
          className="text-sm text-text-secondary"
          data-testid="knowledge-hub-chat-note"
          data-reason={view.finishReason}
        >
          {note}
        </p>
      )}
      {view.serverError && (
        <p
          role="alert"
          className="flex items-start gap-2 rounded-lg bg-destructive/5 px-3 py-2 text-sm text-destructive [overflow-wrap:anywhere]"
          data-testid="knowledge-hub-chat-server-error"
          data-code={view.serverError.code}
        >
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {view.serverError.message
            ? t('chat.failed', { message: view.serverError.message })
            : t('chat.failedNoMessage')}
        </p>
      )}
    </>
  )
}

/** Numbered source chips; numbers match the inline `[n]` markers in the answer. */
function ReferenceChips({ references }: { references: KnowledgeHubChatReference[] }) {
  const { t } = useTranslation('knowledgeHub')
  const [open, setOpen] = useState<{ handle: string; reason: CitationUnavailableReason } | null>(
    null
  )
  const ordered = useMemo(() => citationSnapshotsOf(references), [references])
  const entries = [...ordered.values()]
  const selected = entries.find(entry => entry.handle === open?.handle) ?? null
  return (
    <section
      aria-label={t('chat.sources')}
      data-testid="knowledge-hub-chat-sources"
      className="min-w-0"
    >
      <p className="mb-1 text-xs text-text-muted">{t('chat.sources')}</p>
      <ul className="flex min-w-0 flex-wrap gap-1.5">
        {entries.map((citation, position) => (
          <li key={citation.handle} className="min-w-0 max-w-full">
            <KnowledgeServerCitationChip
              citation={citation}
              compactLabel={`[${citation.referenceIndex ?? position + 1}]`}
              onUnavailable={reason => setOpen(reason ? { handle: citation.handle, reason } : null)}
              unavailableOpen={open?.handle === citation.handle}
            />
          </li>
        ))}
      </ul>
      {selected && open && <CitationSnapshot citation={selected} reason={open.reason} />}
    </section>
  )
}

/** Inline notice with an action, e.g. reconnecting an interrupted answer. */
export function KnowledgeHubChatNotice({
  text,
  action,
  onAction,
  pending = false,
  testId,
}: {
  text: string
  action?: string
  onAction?: () => void
  pending?: boolean
  testId: string
}) {
  return (
    <div
      role="status"
      data-testid={testId}
      className="flex items-center gap-3 rounded-lg bg-warning/10 px-3 py-2 text-sm text-text-primary"
    >
      <span className="min-w-0 flex-1">{text}</span>
      {action && onAction && (
        <Button type="button" size="sm" variant="outline" disabled={pending} onClick={onAction}>
          {action}
        </Button>
      )}
    </div>
  )
}
