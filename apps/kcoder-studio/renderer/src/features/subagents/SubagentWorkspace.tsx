import { ArrowLeft, RefreshCw, LoaderCircle, ChevronDown } from 'lucide-react'
import { ApprovalActivityScope } from '@/components/chat/ApprovalActivity'
import { EvolutionConversationProvider } from '@/kcoder/evolution/EvolutionConversationProvider'
import { ScrollableMessageArea } from '@/components/chat/ScrollableMessageArea'
import { ChatInput, type ChatSubmitOptions } from '@/components/chat/ChatInput'
import { InputDeliveryCheckButton } from '@/components/chat/InputDeliveryCheckButton'
import { ComposerStatusRegion } from '@/components/chat/composer/ComposerStatusRegion'
import { subagentFollowupCommandId } from '@/components/layout/workbench/useSubagentFollowupQueue'
import { ConversationWidgetsContext } from '@/components/chat/widgets/widgetContext'
import {
  DESKTOP_MESSAGE_LIST_CLASS,
  DESKTOP_STICKY_COMPOSER_FOOTER_CLASS,
  DESKTOP_STICKY_COMPOSER_LAYER_CLASS,
  DESKTOP_SCROLL_TO_BOTTOM_BUTTON_CLASS,
} from '@/components/layout/workbench/paneLayoutStyles'
import { subagentConversation } from './subagentConversation'
import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useEscapeKey } from '@/hooks/useEscapeKey'
import { useTranslation } from '@/hooks/useTranslation'
import { useIsMobile } from '@/hooks/useIsMobile'
import { createRandomUuid } from '@/lib/random-id'
import { cn } from '@/lib/utils'
import { isRuntimeInputRejected } from '@/kcoder/rpcOutcome'
import { subagentCommandDigest } from './subagentCommandJournal'
import {
  useSubagentConversationMessages,
  type SubagentConversationHandle,
} from './useSubagentConversation'
import type { RuntimeSubagentSteerResponse } from '@/types/api'
import { isTerminalInput, type InputDeliveryCheckResult } from '@/features/workbench/inputDelivery'
import type { QueuedWorkbenchMessage, RuntimeSubagentStatus, WorkbenchMessage } from '@/types/workbench'
import {
  appendArtifactPage,
  markCommandApplied,
  mergeCommandReceipt,
  type SubagentArtifactPage,
  type SubagentCommand,
} from './subagentWorkspaceState'

export interface SubagentWorkspaceProps {
  className?: string
  /** Observer-only host: no composer, runtime controls, approval UI or App actions. */
  readOnly?: boolean
  /** Native run commands may remain available while message/App content stays passive. */
  readOnlyMessages?: boolean
  instructionHint?: string
  agent: RuntimeSubagentStatus
  parentLabel?: string
  role?: string
  goal?: string
  directory?: string
  currentTool?: string
  progress?: string
  workflowRunId?: string
  workflowNodeId?: string
  runId?: string
  connected: boolean
  /** The host's structured session projection; absence denotes an old read-only target. */
  conversationMessages?: WorkbenchMessage[]
  /**
   * Live structured stream observed by the host. When present it supersedes
   * `conversationMessages`, and only this view re-renders for its increments.
   */
  conversationSource?: SubagentConversationHandle
  conversationActive?: boolean
  conversationLoading?: boolean
  conversationError?: string
  conversationKey?: string
  conversationRunId?: string
  conversationActivityTaskId?: string
  toolsCatalogTaskId?: string
  toolsCatalogServerId?: string
  draft?: string
  onDraftChange?: (value: string | ((current: string) => string)) => void
  /** Return a proven unsent draft to its original owner after the detail closes. */
  onRestoreUnsentDraft?: (value: string) => void
  /** A separate ordinary message for the worker after its current run completes. */
  onQueueFollowup?: (message: string) => boolean
  onGuideQueuedFollowup?: (id: string) => void
  onInterruptQueuedFollowup?: (id: string) => void
  onInterruptAndSend?: SubagentWorkspaceProps['onSteer']
  /** The command owner still reports an unfinished run, even if its transcript has settled. */
  followupRunPending?: boolean
  queuedFollowups?: QueuedWorkbenchMessage[]
  onEditQueuedFollowup?: (id: string) => void
  onCancelQueuedFollowup?: (id: string) => void
  onReorderQueuedFollowups?: (sourceId: string, targetId: string) => void
  queuedFollowupsPaused?: boolean
  onResumeQueuedFollowups?: () => void
  /** Capability gated by the host. Older targets remain readable. */
  canSteer: boolean
  canReadTranscript?: boolean
  onReadArtifact: (
    agentId: string,
    kind: 'output' | 'transcript',
    offset: number
  ) => Promise<SubagentArtifactPage>
  onReadLatest?: (agentId: string, kind: 'output' | 'transcript') => Promise<SubagentArtifactPage>
  onSteer: (
    agentId: string,
    message: string,
    clientMessageId: string
  ) => Promise<RuntimeSubagentSteerResponse>
  /** Must query authority; never re-send an unknown command as a new message. */
  onLookupCommand?: (
    agentId: string,
    clientMessageId: string
  ) => Promise<RuntimeSubagentSteerResponse | null>
  /** Rebuilt from the target's bounded receipt journal, never browser authority. */
  commandHistory?: SubagentCommand[]
  commandEpoch?: number
  retainedCommandCount?: number
  commandLimit?: number
  canArchiveCommands?: boolean
  canStop?: boolean
  onStop?: (agentId: string) => Promise<{ stopped: boolean; status: string; reasonCode?: string }>
  /** The explicit action confirms the exact reviewed server message identities. */
  onArchiveCommands?: (messageIds: string[], expectedEpoch: number) => Promise<boolean>
  onCommandIntent?: (command: SubagentCommand) => void | Promise<void>
  onCommandUpdate?: (command: SubagentCommand) => void | Promise<void>
  /** Existing host question/approval UI, already scoped to this agent by the host. */
  interactions?: React.ReactNode
  onClose: () => void
}

const MAX_VISIBLE_BYTES = 256 * 1024
const MAX_COMMAND_BYTES = 64 * 1024
const EMPTY_MESSAGES: WorkbenchMessage[] = []
const EMPTY_QUEUE: QueuedWorkbenchMessage[] = []
const controlClass =
  'flex min-h-11 items-center justify-center gap-1 rounded-lg px-3 text-sm text-text-secondary hover:bg-surface disabled:opacity-40 md:min-h-7'

/** A view of an existing worker: opening or closing never changes its lifecycle. */
export const SubagentWorkspace = memo(function SubagentWorkspace(props: SubagentWorkspaceProps) {
  const widgets = useContext(ConversationWidgetsContext)
  const { t } = useTranslation('common')
  const mobile = useIsMobile()
  const { agent, connected, canSteer, onReadArtifact, onSteer, onLookupCommand, onClose } = props
  const [kind, setKind] = useState<'output' | 'transcript'>(
    props.canReadTranscript === false ? 'output' : 'transcript'
  )
  const [page, setPage] = useState<SubagentArtifactPage | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [localDraft, setLocalDraft] = useState('')
  const draft = props.draft ?? localDraft
  const setDraft = (value: string | ((current: string) => string)) => {
    if (props.onDraftChange) props.onDraftChange(value)
    else setLocalDraft(value)
  }
  const [commands, setCommands] = useState<SubagentCommand[]>([])
  const [archiving, setArchiving] = useState(false)
  const [stopReceipt, setStopReceipt] = useState<{ runId?: string; status: string } | null>(null)
  const stopStatus = stopReceipt?.runId === props.runId ? stopReceipt?.status : null
  const [readingHistory, setReadingHistory] = useState(false)
  const streamedMessages = useSubagentConversationMessages(props.conversationSource)
  const conversationMessages = props.conversationSource
    ? (streamedMessages ?? EMPTY_MESSAGES)
    : props.conversationMessages
  const structuredConversation = conversationMessages !== undefined
  const composerScope = JSON.stringify([
    props.conversationKey,
    agent.agentId,
    props.conversationRunId ?? props.runId,
  ])
  const currentComposer = useRef<symbol | null>(null)
  const sendingDigests = useRef(new Set<string>())
  const draftRevision = useRef(0)
  useLayoutEffect(() => {
    currentComposer.current = Symbol('subagent composer')
    return () => {
      currentComposer.current = null
      sendingDigests.current = new Set()
    }
  }, [composerScope])
  const running = connected && (
    props.conversationLoading
      ? agent.status === 'running'
      : (props.conversationActive ?? agent.status === 'running')
  )
  const canStop = connected && !props.readOnly && props.canStop && props.onStop
  const generation = useRef(0)
  const dialogRef = useRef<HTMLElement>(null)
  const conversation = useMemo(
    () =>
      conversationMessages ??
      (kind === 'transcript'
        ? subagentConversation(page?.content ?? '', agent.agentId, page?.offset)
        : [
            {
              id: `${agent.agentId}:output`,
              role: 'assistant' as const,
              content: page?.content ?? '',
              status: 'done' as const,
              createdAt: '',
            },
          ]),
    [conversationMessages, kind, page, agent.agentId]
  )
  const readRef = useRef(onReadArtifact)
  const latestRef = useRef(props.onReadLatest)
  useEffect(() => {
    readRef.current = onReadArtifact
  }, [onReadArtifact])
  useEffect(() => {
    latestRef.current = props.onReadLatest
  }, [props.onReadLatest])
  useEscapeKey(onClose, true)

  useEffect(() => {
    const previousFocus = document.activeElement
    dialogRef.current?.querySelector<HTMLElement>('button')?.focus()
    return () => {
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus()
    }
  }, [])

  const read = async (
    offset = 0,
    mode: 'history' | 'latest' = readingHistory ? 'history' : 'latest'
  ) => {
    const request = ++generation.current
    setLoading(true)
    setError(null)
    try {
      const isLatest = mode === 'latest' && latestRef.current !== undefined
      const incoming = isLatest
        ? await latestRef.current!(agent.agentId, kind)
        : await readRef.current(agent.agentId, kind, offset)
      if (request !== generation.current) return
      setPage(current => {
        if (isLatest) return incoming
        const combined = appendArtifactPage(current, incoming)
        if (!combined) return current
        return new TextEncoder().encode(combined.content).byteLength > MAX_VISIBLE_BYTES
          ? incoming
          : combined
      })
      if (!isLatest && offset > 0 && page?.revision !== incoming.revision) {
        setError(t('workbench.subagent_detail_snapshot_changed'))
      }
    } catch (failure) {
      if (request === generation.current) {
        setError(
          failure instanceof Error ? failure.message : t('workbench.subagent_artifact_error')
        )
      }
    } finally {
      if (request === generation.current) setLoading(false)
    }
  }

  useEffect(() => {
    const initialRead =
      connected && !structuredConversation ? setTimeout(() => void read(), 0) : undefined
    return () => {
      clearTimeout(initialRead)
      generation.current += 1
    }
    // Callback identity changes do not reset history; the ref always uses the current host.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.agentId, kind, connected, structuredConversation])

  const appliedSteerMessageIds = agent.appliedSteerMessageIds
  const appliedClientMessageId =
    agent.steerStatus === 'applied' ? agent.clientMessageId : undefined
  // Stable across stream frames so the transcript merge below reruns only on new messages.
  const displayedCommands = useMemo(() => {
    const knownCommands = new Map(
      (props.commandHistory ?? []).map(command => [command.clientMessageId, command])
    )
    for (const command of commands) {
      const historical = knownCommands.get(command.clientMessageId)
      knownCommands.set(
        command.clientMessageId,
        historical && !(historical.status === 'unknown' && command.status !== 'sending')
          ? { ...historical, message: command.message }
          : command
      )
    }
    return Array.from(knownCommands.values()).map(command =>
      markCommandApplied(command, appliedSteerMessageIds ?? [], appliedClientMessageId)
    )
  }, [props.commandHistory, commands, appliedSteerMessageIds, appliedClientMessageId])
  const visibleCommandReceipts = useMemo(() => {
    if (!structuredConversation) return displayedCommands
    const knownMessageIds = new Set(
      conversation
        .filter(message => message.role === 'user')
        .flatMap(message => [
          message.id,
          ...(typeof message.source?.clientMessageId === 'string'
            ? [message.source.clientMessageId]
            : []),
        ])
    )
    return displayedCommands.filter(
      command =>
        command.status !== 'applied' &&
        !knownMessageIds.has(command.clientMessageId) &&
        (!command.messageId || !knownMessageIds.has(command.messageId))
    )
  }, [conversation, displayedCommands, structuredConversation])
  const queuedFollowups = props.queuedFollowups ?? EMPTY_QUEUE
  const queuedFollowupIds = useMemo(
    () => new Set(queuedFollowups.map(subagentFollowupCommandId)),
    [queuedFollowups]
  )
  const hasQueuedFollowups = queuedFollowups.some(message => !isTerminalInput(message.status))
  const queueFollowup = running || props.followupRunPending || hasQueuedFollowups || props.queuedFollowupsPaused
    ? props.onQueueFollowup
    : undefined
  const queueMessages = structuredConversation
    ? [...queuedFollowups, ...visibleCommandReceipts
      .filter(command => !queuedFollowupIds.has(command.clientMessageId))
      .map(command => ({
        id: command.clientMessageId,
        content: command.message || command.clientMessageId,
        status: commandQueueStatus(command.status),
        createdAt: command.createdAtMs ? new Date(command.createdAtMs).toISOString() : '',
        notice: t(`workbench.subagent_command_${command.status}`),
        ...(command.reasonCode ? {
          error: t(`workbench.subagent_command_reason_${command.reasonCode}`),
        } : {}),
      }))]
    : queuedFollowups
  const draftDigest = useMemo(() => subagentCommandDigest(draft.trim()), [draft])
  const unresolvedDuplicate = displayedCommands.some(
    command =>
      (command.status === 'unknown' || command.status === 'sending') &&
      (command.message === draft.trim() || command.bodyDigest === draftDigest)
  )
  const commandCapacityReached =
    (props.retainedCommandCount ?? 0) >= (props.commandLimit ?? 256)
  const submitDisabled = !connected || !canSteer || archiving ||
    (!queueFollowup && (props.conversationLoading || unresolvedDuplicate || commandCapacityReached))

  const submit = async (submittedValue = draft, options?: ChatSubmitOptions) => {
    const message = submittedValue.trim()
    if (
      !message ||
      props.readOnly ||
      !connected ||
      !canSteer ||
      archiving ||
      (props.conversationLoading && !queueFollowup) ||
      (options?.interruptWhenBusy && (!running || !props.onInterruptAndSend))
    )
      return
    setSubmitError(null)
    if (new TextEncoder().encode(message).byteLength > MAX_COMMAND_BYTES) {
      setSubmitError(t('workbench.subagent_detail_message_too_large'))
      return
    }
    const revision = draftRevision.current
    const composer = currentComposer.current
    const clearDraft = () => setDraft(current => draftRevision.current === revision ? '' : current)
    const restoreDraft = () => {
      if (draftRevision.current !== revision) return
      if (currentComposer.current === composer) setDraft(current => current || submittedValue)
      else props.onRestoreUnsentDraft?.(submittedValue)
    }
    if (queueFollowup && !options?.guideWhenBusy && !options?.interruptWhenBusy) {
      if (queueFollowup(message)) clearDraft()
      else setSubmitError(t('workbench.subagent_steer_rejected'))
      return
    }
    const bodyDigest = subagentCommandDigest(message)
    const inFlight = sendingDigests.current
    if (commandCapacityReached) {
      setSubmitError(t('workbench.subagent_detail_capacity'))
      return
    }
    if (inFlight.has(bodyDigest) || displayedCommands.some(command =>
      (command.status === 'unknown' || command.status === 'sending') &&
      (command.message === message || command.bodyDigest === bodyDigest)
    )) {
      setSubmitError(t('workbench.subagent_command_unknown'))
      return
    }
    inFlight.add(bodyDigest)
    const clientMessageId = `cmd:${props.commandEpoch ?? 0}:${createRandomUuid()}`
    const intent: SubagentCommand = {
      clientMessageId,
      message,
      status: 'sending',
      bodyDigest,
      createdAtMs: Date.now(),
    }
    setCommands(current => [...current, intent].slice(-256))
    try {
      try {
        await props.onCommandIntent?.(intent)
      } catch {
        if (currentComposer.current === composer) {
          setCommands(current =>
            current.map(command =>
              command.clientMessageId === clientMessageId
                ? { ...command, status: 'rejected', reasonCode: 'local_intent_unavailable' }
                : command
            )
          )
          setSubmitError(t('workbench.subagent_command_reason_local_intent_unavailable'))
        }
        return
      }
      if (currentComposer.current !== composer) {
        // No request was dispatched. Retire only the original owner's recovery intent.
        setCommands(current => current.filter(command => command.clientMessageId !== clientMessageId))
        try {
          await props.onCommandUpdate?.({ ...intent, status: 'rejected' })
        } catch {
          // A revoked owner cannot update the next owner's journal.
        }
        return
      }
      clearDraft()
      let updated: SubagentCommand
      try {
        const deliver = options?.interruptWhenBusy ? props.onInterruptAndSend! : onSteer
        const receipt = await deliver(agent.agentId, message, clientMessageId)
        if (receipt.agentId !== agent.agentId || receipt.clientMessageId !== clientMessageId) {
          throw new Error('Unexpected subagent command receipt')
        }
        updated = mergeCommandReceipt(intent, receipt)
        if (
          !receipt.accepted && !receipt.queued && !receipt.messageId &&
          ['rejected', 'finishing', 'closed'].includes(receipt.status)
        ) {
          restoreDraft()
          if (currentComposer.current === composer) setSubmitError(
            t(`workbench.subagent_command_${receipt.status}`)
          )
        }
      } catch (failure) {
        if (isRuntimeInputRejected(failure)) {
          updated = { ...intent, status: 'rejected' }
          restoreDraft()
          if (currentComposer.current === composer)
            setSubmitError(failure instanceof Error ? failure.message : t('workbench.subagent_steer_rejected'))
        } else {
          updated = { ...intent, status: 'unknown' }
        }
      }
      if (currentComposer.current === composer) setCommands(current => current.map(command =>
        command.clientMessageId === clientMessageId ? updated : command
      ))
      try {
        await props.onCommandUpdate?.(updated)
      } catch {
        if (currentComposer.current === composer)
          setSubmitError(t('workbench.subagent_detail_journal_unavailable'))
      }
    } finally {
      inFlight.delete(bodyDigest)
    }
  }

  const archive = async () => {
    if (
      props.readOnly ||
      !props.onArchiveCommands ||
      archiving ||
      !connected ||
      !props.canArchiveCommands
    )
      return
    setArchiving(true)
    try {
      const ids = displayedCommands
        .map(command => command.messageId)
        .filter((id): id is string => Boolean(id))
      const success = await props.onArchiveCommands(ids, props.commandEpoch ?? 0)
      if (success) setCommands([])
    } catch {
      setError(t('workbench.subagent_detail_archive_unknown'))
    } finally {
      setArchiving(false)
    }
  }

  const stop = async () => {
    if (!canStop) return
    const runId = props.runId
    const composer = currentComposer.current
    try {
      const result = await canStop(agent.agentId)
      if (currentComposer.current === composer) setStopReceipt({ runId, status: result.status })
    } catch {
      if (currentComposer.current === composer) setStopReceipt({ runId, status: 'cleanup_unknown' })
    }
  }

  const lookup = async (command: SubagentCommand): Promise<InputDeliveryCheckResult> => {
    if (!onLookupCommand || !connected) return 'unavailable'
    const composer = currentComposer.current
    try {
      const receipt = await onLookupCommand(agent.agentId, command.clientMessageId)
      if (receipt?.agentId === agent.agentId && receipt.clientMessageId === command.clientMessageId) {
        const updated = mergeCommandReceipt(command, receipt)
        if (currentComposer.current === composer) {
          setCommands(current =>
            current.some(item => item.clientMessageId === command.clientMessageId)
              ? current.map(item => mergeCommandReceipt(item, receipt))
              : [...current, updated]
          )
        }
        try {
          await props.onCommandUpdate?.(updated)
        } catch {
          if (currentComposer.current === composer)
            setError(t('workbench.subagent_detail_journal_unavailable'))
        }
        return updated.status === 'unknown' ? 'unconfirmed' : 'confirmed'
      }
      return receipt ? 'unavailable' : 'unconfirmed'
    } catch {
      // An observation failure cannot prove rejection and must keep the original identity.
      return 'unavailable'
    }
  }

  const workspace = (
    <div
      className={cn(
        'absolute inset-0 z-modal flex bg-background [-webkit-app-region:no-drag]',
        props.className
      )}
    >
      <section
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="subagent-workspace-title"
        data-testid="subagent-workspace"
        className="flex h-full w-full min-w-0 flex-col bg-background text-text-primary"
        onClick={event => event.stopPropagation()}
        onKeyDown={event => {
          if (event.key !== 'Tab') return
          const controls = Array.from(
            dialogRef.current?.querySelectorAll<HTMLElement>(
              'button, textarea, input, select, summary, a[href], [contenteditable="true"], [tabindex]'
            ) ?? []
          ).filter(
            element =>
              element.tabIndex >= 0 &&
              !('disabled' in element && element.disabled) &&
              !element.closest('[hidden], [aria-hidden="true"]') &&
              (element.tagName === 'SUMMARY' || !element.closest('details:not([open])'))
          )
          if (!controls?.length) return
          const first = controls[0]
          const last = controls[controls.length - 1]
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first.focus()
          }
        }}
      >
        <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/50 px-4 py-3 md:px-6">
          <button
            type="button"
            className={controlClass}
            onClick={onClose}
            data-testid="subagent-workspace-back"
          >
            <ArrowLeft className="h-4 w-4" />
            {t('workbench.subagent_detail_back')}
          </button>
          <h2
            id="subagent-workspace-title"
            className="min-w-0 flex-1 truncate text-base font-medium"
          >
            {agent.agentName}
          </h2>
          <span className="flex items-center gap-2 text-xs text-text-secondary">
            {(structuredConversation
              ? props.conversationActive && agent.status === 'running'
              : agent.status === 'running') &&
              connected && <LoaderCircle className="size-3 animate-spin" />}
            {t(`workbench.subagent_${agent.status}`)}
          </span>
        </header>
        <div className="shrink-0 px-6">
          <div className="mx-auto w-full max-w-3xl">
            <details className="mb-3 text-xs text-text-muted">
              <summary className="flex w-fit cursor-pointer items-center gap-1 py-2">
                <ChevronDown className="size-3" />
                {t('workbench.subagent_detail_context')}
              </summary>
              <dl className="max-h-48 space-y-2 overflow-y-auto rounded-xl bg-surface/40 p-4 text-sm text-text-secondary">
                {[
                  ['identity', agent.agentId],
                  ['run', props.runId],
                  ['parent', props.parentLabel],
                  ['role', props.role],
                  ['goal', props.goal],
                  ['directory', props.directory],
                  ['tool', props.currentTool],
                  ['progress', props.progress],
                  [
                    'workflow',
                    [props.workflowRunId, props.workflowNodeId].filter(Boolean).join(' / '),
                  ],
                ]
                  .filter(([, value]) => value)
                  .map(([label, value]) => (
                    <div key={label} className="flex flex-wrap gap-x-2">
                      <dt>{t(`workbench.subagent_detail_${label}`)}</dt>
                      <dd className="break-all">{value}</dd>
                    </div>
                  ))}
              </dl>
            </details>
            {!connected && !props.readOnly && !props.conversationError && (
              <p role="status" className="mb-3 text-sm text-text-secondary">
                {t('workbench.subagent_detail_disconnected')}
              </p>
            )}
            {stopStatus && (
              <p
                role="status"
                data-testid="subagent-workspace-stop-status"
                className="mb-3 text-sm text-text-secondary"
              >
                {t(`workbench.subagent_stop_${stopStatus}`)}
              </p>
            )}
            {!structuredConversation && (
              <p className="mb-2 text-xs text-text-muted" role="status">
                {t('workbench.subagent_detail_legacy_history')}
              </p>
            )}
            {!structuredConversation && (
              <nav
                className="mb-2 flex flex-wrap items-center gap-1"
                aria-label={t('workbench.subagent_detail_records')}
              >
                {(['transcript', 'output'] as const)
                  .filter(tab => tab !== 'transcript' || props.canReadTranscript !== false)
                  .map(tab => (
                    <button
                      key={tab}
                      type="button"
                      className={controlClass}
                      aria-pressed={kind === tab}
                      onClick={() => {
                        setKind(tab)
                        setReadingHistory(false)
                        setPage(null)
                        setError(null)
                      }}
                    >
                      {t(`workbench.subagent_detail_${tab}`)}
                    </button>
                  ))}
                <button
                  type="button"
                  className={controlClass}
                  disabled={!connected || loading}
                  onClick={() => {
                    setReadingHistory(false)
                    void read(0, 'latest')
                  }}
                  data-testid="subagent-workspace-refresh"
                >
                  <RefreshCw className="h-4 w-4" />
                  {t('workbench.subagent_detail_refresh')}
                </button>
                {props.onReadLatest && (
                  <button
                    type="button"
                    data-testid="subagent-workspace-history"
                    className={controlClass}
                    disabled={!connected || loading}
                    onClick={() => {
                      setReadingHistory(true)
                      void read(0, 'history')
                    }}
                  >
                    {t('workbench.subagent_detail_history')}
                  </button>
                )}
              </nav>
            )}
            {props.conversationError && (
              <p role="status" className="mb-2 text-sm text-text-secondary">
                {props.readOnly || props.readOnlyMessages
                  ? props.conversationError
                  : t('workbench.subagent_detail_stream_error')}
              </p>
            )}
            {props.canReadTranscript === false && !structuredConversation && (
              <p className="mb-3 text-xs text-text-muted">
                {t('workbench.subagent_detail_public_history_unavailable')}
              </p>
            )}

            {error && (
              <p role="alert" className="mb-3 text-sm text-destructive">
                {error}
              </p>
            )}
            {loading && !page && (
              <p role="status" className="text-sm text-text-muted">
                {t('workbench.subagent_artifact_loading')}
              </p>
            )}
            {page?.truncated && page.nextOffset === undefined && (
              <p className="mt-3 text-xs text-text-muted">
                {t('workbench.subagent_artifact_truncated')}
              </p>
            )}
            {readingHistory && page && page.offset > 0 && (
              <p className="mt-3 text-xs text-text-muted">
                {t('workbench.subagent_detail_window')}
              </p>
            )}
            {page?.nextOffset !== undefined && (
              <button
                type="button"
                className={controlClass}
                disabled={loading || !connected}
                onClick={() => {
                  setReadingHistory(true)
                  void read(page.nextOffset, 'history')
                }}
              >
                {t('workbench.subagent_detail_more')}
              </button>
            )}
          </div>
        </div>
        <div data-testid="subagent-workspace-records" className="flex min-h-0 flex-1 flex-col">
          <EvolutionConversationProvider
            address={
              structuredConversation && !props.readOnly && props.toolsCatalogTaskId && props.toolsCatalogServerId
                ? { deviceId: props.toolsCatalogServerId, taskId: props.toolsCatalogTaskId }
                : null
            }
            subagentId={agent.agentId}
            promotionNotice={false}
          >
          <ScrollableMessageArea
            messages={conversation}
            loading={structuredConversation ? props.conversationLoading : loading && !page}
            isWaitingForAssistant={Boolean(props.conversationActive && connected)}
            conversationKey={props.conversationKey ?? `${agent.agentId}:${kind}`}
            processRunId={structuredConversation ? props.conversationRunId ?? props.runId : undefined}
            toolsCatalogTaskId={props.toolsCatalogTaskId}
            toolsCatalogServerId={props.toolsCatalogServerId}
            toolActivityTaskId={connected ? props.conversationActivityTaskId ?? null : null}
            scrollTestId="subagent-workspace-scroll"
            messageListClassName={mobile ? undefined : DESKTOP_MESSAGE_LIST_CLASS}
            scrollButtonClassName={DESKTOP_SCROLL_TO_BOTTOM_BUTTON_CLASS}
            hideRequestUserInputBlocks={props.readOnly || props.readOnlyMessages || Boolean(props.interactions)}
            stickyFooterClassName={`${DESKTOP_STICKY_COMPOSER_FOOTER_CLASS} from-background via-background`}
            stickyFooter={
              <div className={mobile ? 'mx-auto w-full px-4' : DESKTOP_STICKY_COMPOSER_LAYER_CLASS}>
                <ComposerStatusRegion ownerKey={JSON.stringify([props.conversationKey ?? agent.agentId,
                  props.conversationRunId ?? props.runId])}>
                {!props.readOnly && !props.readOnlyMessages && props.interactions}
                <div className="max-h-48 overflow-y-auto">
                  {!structuredConversation && visibleCommandReceipts.length > 0 && (
                    <ol data-testid="subagent-workspace-commands" className="space-y-2 pb-2">
                      {visibleCommandReceipts.map(command => (
                        <li
                          key={command.clientMessageId}
                          data-client-message-id={command.clientMessageId}
                          className="ml-auto max-w-[85%] text-sm"
                        >
                          {!structuredConversation && (
                            <p className="whitespace-pre-wrap break-words text-sm">
                              {command.message || command.clientMessageId}
                            </p>
                          )}
                          <span className="text-xs text-text-muted">
                            {t(`workbench.subagent_command_${command.status}`)}
                          </span>
                          {command.reasonCode && (
                            <p className="text-xs text-text-muted">
                              {t(`workbench.subagent_command_reason_${command.reasonCode}`)}
                            </p>
                          )}
                          {command.status === 'unknown' && onLookupCommand && (
                            <InputDeliveryCheckButton
                              key={composerScope}
                              className={controlClass}
                              disabled={!connected}
                              onCheck={() => lookup(command)}
                            />
                          )}
                        </li>
                      ))}
                    </ol>
                  )}
                  {commandCapacityReached && (
                    <p role="status" className="mt-3 text-sm text-text-secondary">
                      {t('workbench.subagent_detail_capacity')}
                    </p>
                  )}
                  {!props.readOnly &&
                    props.onArchiveCommands &&
                    (!structuredConversation || commandCapacityReached) && (
                      <button
                        type="button"
                        data-testid="subagent-workspace-archive"
                        className={controlClass}
                        disabled={
                          !connected ||
                          archiving ||
                          unresolvedDuplicate ||
                          !props.canArchiveCommands ||
                          displayedCommands.some(
                            command => command.status === 'unknown' || command.status === 'sending'
                          ) ||
                          displayedCommands.length !== props.retainedCommandCount
                        }
                        onClick={() => void archive()}
                      >
                        {t('workbench.subagent_detail_archive')}
                      </button>
                    )}
                </div>
                {!props.readOnly && (
                  <ChatInput
                    variant="desktop"
                    historyMessages={conversation}
                    inputHistoryScope={composerScope}
                    textOnly
                    canQueueWhileStreaming={Boolean(props.onQueueFollowup)}
                    canInterruptWhileStreaming={running && Boolean(props.onInterruptAndSend)}
                    inputTestId="subagent-workspace-input"
                    sendTestId="subagent-workspace-send"
                    pauseTestId="subagent-workspace-stop"
                    value={draft}
                    onChange={value => {
                      draftRevision.current += 1
                      setSubmitError(null)
                      setDraft(value)
                    }}
                    onSubmit={submit}
                    disabled={false}
                    submitDisabled={submitDisabled}
                    error={submitError}
                    placeholder={t('workbench.follow_up_placeholder')}
                    isStreaming={running || Boolean(canStop)}
                    onPause={canStop ? stop : undefined}
                    queuedMessages={queueMessages}
                    queuePaused={props.queuedFollowupsPaused}
                    onResumeQueue={props.onResumeQueuedFollowups}
                    onSendQueuedAsGuidance={running && canSteer && !archiving ? props.onGuideQueuedFollowup : undefined}
                    onInterruptAndSendQueuedMessage={running && canSteer && !archiving ? props.onInterruptQueuedFollowup : undefined}
                    onEditQueuedMessage={props.onEditQueuedFollowup}
                    onCancelQueuedMessage={props.onCancelQueuedFollowup}
                    onReorderQueuedMessages={props.onReorderQueuedFollowups}
                    canManageQueuedMessage={id => queuedFollowups.some(message =>
                      message.id === id && ['queued', 'failed'].includes(message.status)
                    )}
                    onCheckQueuedMessage={connected && onLookupCommand ? async id => {
                      const pending = queuedFollowups.find(message => message.id === id)
                      const clientMessageId = pending ? subagentFollowupCommandId(pending) : id
                      if (!clientMessageId) return 'unavailable'
                      const command = displayedCommands.find(item => item.clientMessageId === clientMessageId)
                      if (command) return lookup(command)
                      if (pending?.status === 'unknown') {
                        return lookup({
                          clientMessageId,
                          message: pending.content,
                          status: 'unknown',
                        })
                      }
                      return 'unavailable'
                    } : undefined}
                    toolbarLeadingContext={props.instructionHint || !canSteer ?
                      <span className="text-xs text-text-muted">
                        {props.instructionHint ?? t('workbench.subagent_detail_read_only')}
                      </span> : undefined}
                  />
                )}
                </ComposerStatusRegion>
              </div>
            }
          />
          </EvolutionConversationProvider>
        </div>
      </section>
    </div>
  )
  return (
    <ConversationWidgetsContext.Provider value={props.readOnly || props.readOnlyMessages ? null : widgets}>
      <ApprovalActivityScope>{workspace}</ApprovalActivityScope>
    </ConversationWidgetsContext.Provider>
  )
})

function commandQueueStatus(status: string): QueuedWorkbenchMessage['status'] {
  switch (status) {
    case 'sending':
    case 'unknown':
      return status
    case 'queued':
    case 'queued_live':
    case 'queued_paused':
    case 'queued_behind_blocked':
      return 'queued'
    case 'leased':
    case 'resuming':
      return 'accepted'
    default:
      return 'failed'
  }
}
