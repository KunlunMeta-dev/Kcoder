import { PolicyLabel } from './NodePolicy'
import { TaskDependencyGraph } from './TaskDependencyGraph'
import { createPendingOperations } from './pendingOperations'
import {
  reportRequest,
  reportStop,
  reportTarget,
  stoppableReport,
  type ReportStopEvent,
} from './reportStop'
import { TeamAssignments } from './TeamAssignments'
import { ProjectWorkspace } from './ProjectWorkspace'
import { isFollowup, projectHeading } from './feedbackEvidence'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowUpRight,
  Ban,
  ChevronDown,
  ChevronRight,
  Copy,
  History,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Square,
  SquarePen,
  X,
} from 'lucide-react'
import {
  ApprovalSealIcon,
  ExecutionPlanIcon,
  ProjectBoundaryIcon,
  ProjectEvidenceIcon,
  ProjectFilesIcon,
  ProjectNetworkIcon,
  ProjectShelfIcon,
} from './TeamIcons'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { createRandomUuid } from '@/lib/random-id'
import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import { requestLocalExecutor } from '@/host/localExecutor'
import { captureAccountContextRevision } from '@/kcoder/accountContextEvents'
import type {
  TeamAttempt,
  TeamCapabilities,
  TeamGraph,
  TeamMethod,
  TeamNode,
  TeamOperation,
  TeamReply,
  TeamRoot,
} from '@/kcoder/gateway/runtime/teamWork'
import { isStandalonePreview } from '../taskBoardModel'
import type { TaskWorkspaceThreadChoice } from '../NativeTaskWorkspace'
import styles from './TeamWorkbench.module.css'
import { actionClass, Decision, Notice } from './TeamUi'
import { ProjectDraft } from './ProjectDraft'
import { editForComparison, type PausedEdit } from './draftEdit'
import {
  CoordinationAdvice,
  CoordinationControls,
  CoordinationSession,
} from './ProjectCoordination'
import { useCoordination } from './useCoordination'
import { ReportPreview } from './ReportPreview'
import { GraphState, NodeStatus, ProgressSummary, References } from './ProjectProgress'
import { projectProgress, type Progress } from './projectProgressModel'
import { WorkRequirement } from './WorkRequirement'
import { ProjectExecution, type OpenExecution, type ProjectActivity } from './ProjectExecution'
import { projectCanRun, type ProjectTurn } from '@/kcoder/gateway/runtime/teamProjectExecution'
import { reservedMember } from '@/kcoder/gateway/runtime/teamWorkspaceMembers'

type Action = 'start' | 'pause' | 'resume' | 'stop' | 'approve' | 'reject' | 'retry'
const actionIcons = {
  start: Play,
  pause: Pause,
  resume: Play,
  stop: Square,
  approve: ApprovalSealIcon,
  reject: Ban,
  retry: RotateCcw,
}
type Issue =
  | 'capacityUnavailable'
  | 'budgetExhausted'
  | 'integrationStale'
  | 'integrationUnavailable'
  | 'integrationBlocked'
  | 'integrationUncommitted'
  | 'siteChanged'
  | 'siteHeld'
  | 'siteBusy'
  | 'siteUnavailable'
  | 'expertUnavailable'
  | 'completionBlocked'
  | 'independentReviewRequired'
  | 'feedbackReviewerRequired'
  | 'executorChanged'
  | 'staleDraft'
  | 'assignmentPending'
  | 'recheckFailed'
  | 'suggestionUnknown'
  | 'invalid'
  | 'unavailable'
  | 'refused'
  | 'unknown'
type Pending = { method: TeamMethod; requestId: string }
type Confirmation = {
  strict?: boolean
  action: Action
  attempt?: TeamAttempt
  graph: TeamGraph
  complete?: boolean
  executor?: TeamReply['executor']
}
interface Props {
  archived?: boolean
  copyProject?: (graph: TeamGraph) => void
  onOpenExecution?: OpenExecution
  initialGraph?: TeamGraph
  initialGraphs?: TeamGraph[]
  selected: TaskWorkspaceThreadChoice
  choices: TaskWorkspaceThreadChoice[]
  serverId: string
  owner: string
  isCurrent: () => boolean
  open: (source: TaskWorkspaceThreadChoice) => void
}
function activeAttempt(graph: TeamGraph, attempt: TeamAttempt) {
  return graph.attempts.every(
    other =>
      other.nodeId !== attempt.nodeId || other === attempt || other.generation < attempt.generation
  )
}
export function TeamProjectPanel(props: Props) {
  return (
    <CoordinationSession key={props.owner}>
      <ProjectPanel {...props} />
    </CoordinationSession>
  )
}

function ProjectPanel({
  selected,
  choices,
  serverId,
  owner,
  isCurrent,
  open,
  initialGraph,
  initialGraphs,
  onOpenExecution,
  archived = false,
  copyProject,
}: Props) {
  const { t } = useTranslation('taskWorkspace')
  const session = useCoordination()
  const root: TeamRoot = {
    deviceId: serverId,
    workspacePath: selected.workspacePath!,
    threadId: selected.threadId,
    workId: selected.workId!,
  }
  const [unresolved] = useState(() => createPendingOperations(root, owner))
  const [stops] = useState(() => reportStop(root, owner))
  const [stopStatus, setStopStatus] = useState<ReportStopEvent>()
  const [lostTarget, setLostTarget] = useState<ReturnType<typeof reportTarget>>()
  const [confirmPendingStop, setConfirmPendingStop] = useState(false)
  const [caps, setCaps] = useState<TeamCapabilities>()
  const [graphs, setGraphs] = useState<TeamGraph[] | undefined>(initialGraphs)
  const [graph, setGraph] = useState<TeamGraph | undefined>(initialGraph)
  const [activity, setActivity] = useState<ProjectActivity>('checking')
  const [editable, setEditable] = useState<PausedEdit>()
  const [pausedEdit, setPausedEdit] = useState<PausedEdit>()
  const [conflict, setConflict] = useState<true | TeamGraph>()
  const [comparison, setComparison] = useState<{ paused?: PausedEdit }>()
  const [merged, setMerged] = useState(false)
  const [focusMode, setFocusMode] = useState(false)
  const focusButton = useRef<HTMLButtonElement>(null)
  const [filter, setFilter] = useState<Progress>()
  const [editing, setEditing] = useState<boolean | 'copy'>(false)
  const [receipt, setReceipt] = useState<TeamOperation>()
  const [pending, setPending] = useState<Pending | undefined>(() => unresolved.get())
  const [issue, setIssue] = useState<Issue>()
  const [executorIssue, setExecutorIssue] = useState<{ graph: TeamGraph; message: string }>()
  const [confirmation, setConfirmation] = useState<Confirmation>()
  const [outputs, setOutputs] = useState<TeamReply['outputs']>()
  const inspected =
    !!graph?.resultId &&
    ['waiting_review', 'completed'].includes(graph.state) &&
    !!outputs?.length &&
    outputs.length === graph?.nodes.length &&
    graph.nodes.every(node =>
      outputs.some(
        row =>
          row.nodeId === node.nodeId &&
          row.text.trim() &&
          graph.attempts.some(
            attempt =>
              attempt.nodeId === node.nodeId &&
              attempt.attemptId === row.attemptId &&
              activeAttempt(graph, attempt) &&
              (attempt.state === 'verified' || attempt.state === 'reported')
          )
      )
    )
  const canComplete =
    !!caps?.complete &&
    inspected &&
    graph?.state === 'waiting_review' &&
    graph.attempts
      .filter(attempt => activeAttempt(graph, attempt))
      .every(attempt => attempt.state === 'verified')
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const progressEpoch = useRef(0)
  const alive = useRef(0)
  const current = (id: number) => id === alive.current && isCurrent()
  const displayState = (state: string) =>
    /^[a-z_]+$/.test(state)
      ? t('team.states.' + state, { defaultValue: t('team.states.unknown') })
      : t('team.states.unknown')
  const candidates = choices.filter(
    c =>
      c.threadId !== selected.threadId &&
      c.workId !== selected.workId &&
      c.workId &&
      c.workspacePath &&
      sameWorkspacePath(c.workspacePath, root.workspacePath) &&
      c.board?.work?.threadId === c.threadId &&
      c.board.work.workId === c.workId &&
      !c.board?.stale &&
      !c.board.workScanIncomplete
  )
  const emptyChoices = caps?.prepare
    ? choices.filter(
        c =>
          c.threadId !== selected.threadId &&
          !c.workId &&
          !!c.workspacePath &&
          sameWorkspacePath(c.workspacePath, root.workspacePath) &&
          c.board &&
          !c.board.stale &&
          !c.board.workScanIncomplete &&
          !isStandalonePreview(c.board.task)
      )
    : undefined
  const findSource = (node: TeamNode) =>
    node.scopeRef === 'prepare' && emptyChoices?.some(c => c.threadId === node.sourceThreadId)
      ? emptyChoices.find(c => c.threadId === node.sourceThreadId)
      : candidates.find(c => c.workId === node.workId && c.threadId === node.sourceThreadId)
  const directProject = !!onOpenExecution && root.workId.startsWith('team-project-')
  const workspaceExecution =
    !archived &&
    directProject &&
    caps?.attached &&
    caps.run &&
    caps.executor === 'native' &&
    graph &&
    projectCanRun(graph)
  const noReports = workspaceExecution && graph?.state === 'draft' && graph.attempts.length === 0
  const deferred = !!workspaceExecution && !!graph?.nodes.every(reservedMember)
  const canAdjust = deferred && noReports && editable !== undefined
  const missingSource = (node: TeamNode) => !(deferred && reservedMember(node)) && !findSource(node)
  const stopping = stopStatus?.stage === 'checking' || stopStatus?.stage === 'offline'
  const canProtect = !!caps?.run && !!caps.attached && !archived && !busy && !stopping
  const pendingTarget =
    pending && reportRequest(pending) && (!graph || graph.state === 'draft')
      ? { pending }
      : !graph
        ? lostTarget
        : undefined
  const canRead = !!caps?.read && !busy && !pending && !stopping && issue !== 'unavailable'
  const active = canRead && !!caps?.attached && !archived
  const invoke = (method: TeamMethod, body: Record<string, unknown> = {}) =>
    requestLocalExecutor<TeamReply>(
      'runtime.teamWork.request',
      { ...root, method, body, approvedExecutor: caps?.executor },
      { signal: AbortSignal.timeout(method === 'team/plan/suggest' ? 75000 : 30000) }
    )
  const capabilities = () =>
    requestLocalExecutor<TeamCapabilities>(
      'runtime.teamWork.request',
      { ...root, method: 'capabilities' },
      { signal: AbortSignal.timeout(8000) }
    )
  const { deviceId, workspacePath, threadId, workId } = root
  const onStop = useEffectEvent((event: ReportStopEvent) => {
    // A retained pane may be hidden while the acknowledgement arrives.
    // The subscription verifies the original account, project and target.
    setStopStatus(event)
    if (event.stage !== 'accepted' && event.stage !== 'ended') return
    const target = event.operation?.graphId ?? event.graph?.graphId
    if (graph && graph.graphId !== target) return
    progressEpoch.current++
    setLostTarget(undefined)
    setOutputs(undefined)
    setIssue(undefined)
    setReceipt(event.operation)
    // An exact stop can be accepted after access to a source was revoked.
    // Keep only the verified receipt unless the host also returned a graph.
    setGraph(event.graph)
    if (!event.graph) setGraphs(undefined)
  })
  useEffect(() => {
    const unsubscribe = stops.subscribe(event => onStop(event))
    if (caps?.run && caps.attached && !archived) stops.restore()
    return unsubscribe
  }, [stops, caps?.run, caps?.attached, archived])
  useEffect(() => {
    const id = ++alive.current
    const controller = new AbortController()
    void requestLocalExecutor<TeamCapabilities>(
      'runtime.teamWork.request',
      { deviceId, workspacePath, threadId, workId, method: 'capabilities' },
      { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]) }
    )
      .then(value => {
        if (alive.current === id) setCaps(value)
      })
      .catch(() => {
        if (alive.current === id) setIssue('unavailable')
      })
    return () => {
      alive.current = id + 1
      controller.abort()
    }
  }, [deviceId, workspacePath, threadId, workId])
  const run = async <T,>(job: (id: number) => Promise<T>, failure: Issue = 'unavailable') => {
    if (lock.current || !isCurrent()) return
    lock.current = true
    progressEpoch.current++
    const id = alive.current
    setBusy(true)
    setIssue(undefined)
    setExecutorIssue(undefined)
    setConfirmation(undefined)
    try {
      return await job(id)
    } catch {
      if (current(id)) {
        if (failure === 'unavailable' && !editing) {
          setGraph(undefined)
          setGraphs(undefined)
          setOutputs(undefined)
        }
        setIssue(unresolved.get() && failure !== 'recheckFailed' ? 'unknown' : failure)
      }
    } finally {
      lock.current = false
      if (current(id)) setBusy(false)
    }
  }
  const show = (reply: TeamReply) => {
    if (!reply?.graph) throw Error('TEAM_GRAPH_MISSING')
    setLostTarget(undefined)
    setConfirmPendingStop(false)
    if (!stopping) setStopStatus(undefined)
    setFilter(undefined)
    setGraph(reply.graph)
    setReceipt(reply.operation)
    setOutputs(undefined)
    setEditing(false)
    setPausedEdit(undefined)
    setConflict(undefined)
    setComparison(undefined)
    setMerged(false)
  }
  const refresh = (graphId?: string, inspect = false) =>
    run(async id => {
      const available = await capabilities()
      if (!current(id)) return
      setCaps(available)
      if (!available?.read) return
      const reply = graphId
        ? await invoke(inspect ? 'team/result/read' : 'team/read', { graphId })
        : await invoke('team/list')
      if (!current(id)) return
      if (graphId) {
        show(reply)
        if (inspect) {
          if (
            reply.refused ||
            !reply.outputs?.length ||
            reply.outputs.length !== reply.graph?.nodes.length
          )
            setIssue('unavailable')
          else setOutputs(reply.outputs)
        }
      } else {
        if (!reply.graphs) throw Error('TEAM_LIST_MISSING')
        setGraphs(reply.graphs)
        setGraph(undefined)
        setReceipt(undefined)
        setOutputs(undefined)
        setEditing(false)
      }
    })
  const readProgress = async (signal: AbortSignal) => {
    if (!graph || !active || confirmation || lock.current || !isCurrent()) return
    const id = alive.current
    const epoch = progressEpoch.current
    const account = captureAccountContextRevision()
    const valid = () =>
      !signal.aborted &&
      !lock.current &&
      progressEpoch.current === epoch &&
      account(deviceId) &&
      current(id) &&
      !document.hidden
    try {
      const reply = await requestLocalExecutor<TeamReply>(
        'runtime.teamWork.request',
        {
          ...root,
          method: 'team/read',
          body: { graphId: graph.graphId },
          approvedExecutor: caps?.executor,
        },
        { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) }
      )
      if (!valid()) return
      const next = reply.graph
      if (
        !next ||
        next.graphId !== graph.graphId ||
        next.threadId !== threadId ||
        next.workId !== workId
      )
        throw Error('TEAM_GRAPH_MISSING')
      if (next.graphRevision <= graph.graphRevision) {
        if (!receipt && next.graphRevision === graph.graphRevision && reply.operation)
          setReceipt(reply.operation)
        return
      }
      setGraph(next)
      setReceipt(reply.operation)
      setOutputs(undefined)
    } catch {
      if (!valid()) return
      // Access may have changed. Drop the stale graph and require an explicit refresh.
      if (stoppableReport(graph)) setLostTarget(reportTarget(graph, receipt))
      setGraph(undefined)
      setGraphs(undefined)
      setReceipt(undefined)
      setOutputs(undefined)
      setIssue('unavailable')
    }
  }
  const reconcile = () =>
    run(async id => {
      if (!pending) return
      const reply = await invoke('team/operation/read', { ...pending })
      if (!current(id)) return
      const op = reply.operation
      if (
        !op ||
        op.state !== 'accepted' ||
        op.requestId !== pending.requestId ||
        op.method !== pending.method
      ) {
        setIssue('recheckFailed')
        return
      }
      const fresh = await invoke('team/read', { graphId: op.graphId }).catch(() => undefined)
      if (!current(id)) return
      if (
        fresh?.graph &&
        !fresh.refused &&
        fresh.graph.graphId === op.graphId &&
        fresh.graph.threadId === threadId &&
        fresh.graph.workId === workId
      )
        show(fresh)
      else {
        if (op.method !== 'team/control' || fresh?.graph) throw Error('TEAM_GRAPH_MISSING')
        // An exact accepted receipt survives a revoked or unavailable graph.
        // Clear the view before releasing the mutation fence.
        setGraph(undefined)
        setGraphs(undefined)
        setOutputs(undefined)
        setIssue('unavailable')
      }
      setReceipt(op)
      if (unresolved.clear(pending)) setPending(undefined)
      else setIssue('recheckFailed')
    }, 'recheckFailed')
  const mutate = async (id: number, method: TeamMethod, body: Record<string, unknown>) => {
    if (!active || !current(id) || unresolved.get()) return
    const intent = { requestId: createRandomUuid(), method }
    if (!unresolved.put(intent)) {
      setPending(unresolved.get())
      setIssue('unavailable')
      return
    }
    setReceipt(undefined)
    setPending(intent)
    let reply = await invoke(method, { ...body, requestId: intent.requestId })
    if (!current(id)) return
    if (reply.refused) {
      const reason = (
        [
          'integrationStale',
          'capacityUnavailable',
          'budgetExhausted',
          'integrationUnavailable',
          'integrationBlocked',
          'integrationUncommitted',
          'siteChanged',
          'siteBusy',
          'siteUnavailable',
          'siteHeld',
          'independentReviewRequired',
          'feedbackReviewerRequired',
          'executorChanged',
          'staleDraft',
          'assignmentPending',
          'expertUnavailable',
          'completionBlocked',
        ] as const
      ).find(key => reply[key])
      setIssue(reason ?? 'refused')
      if (reply.staleDraft && method === 'team/plan/save' && body.graphId) setConflict(true)
    } else {
      if (reply.operation?.requestId !== intent.requestId || reply.operation.method !== method)
        throw Error('TEAM_OPERATION_MISMATCH')
      if (
        !reply.graph &&
        method === 'team/knowledge/set' &&
        body.action === 'revoke' &&
        reply.operation.graphId === body.graphId &&
        reply.operation.state === 'accepted'
      ) {
        // Receipt first. Do not keep a revoked excerpt if re-reading the
        // original project fails or its membership is no longer readable.
        setOutputs(undefined)
        const fresh = await invoke('team/read', { graphId: body.graphId }).catch(() => undefined)
        if (!current(id)) return
        if (fresh?.graph) {
          show(fresh)
          reply = { ...reply, graph: fresh.graph }
        } else {
          setGraph(undefined)
          setGraphs(undefined)
        }
        setReceipt(reply.operation)
      } else show(reply)
    }
    if (unresolved.clear(intent)) setPending(undefined)
    else setIssue('recheckFailed')
    return reply
  }
  const libraryAction: import('./KnowledgeLibrary').LibraryAction = (method, body) =>
    run(async id => {
      if (method === 'team/library/save' || method === 'team/knowledge/set')
        return mutate(id, method, body)
      const reply = await invoke(method, body)
      if (!current(id)) return
      if (reply.graph && reply.graph.graphRevision > (graph?.graphRevision ?? 0)) show(reply)
      return reply
    }, 'refused')
  const capacityAction = (graphId: string) =>
    run(async id => {
      const reply = await invoke('team/capacity/read', { graphId })
      if (!current(id)) return
      if (reply.graph && reply.graph.graphRevision > (graph?.graphRevision ?? 0)) show(reply)
      return reply
    }, 'capacityUnavailable')
  const integrationAction: import('./CombinedReview').IntegrationAction = (method, body) =>
    run(async id => {
      if (
        method !== 'team/integration/read' &&
        method !== 'team/integration/preview' &&
        method !== 'team/integration/draft'
      )
        return mutate(id, method, body)
      const reply = await invoke(method, body)
      if (!current(id)) return
      if (reply.refused)
        setIssue(
          reply.integrationStale
            ? 'integrationStale'
            : reply.integrationUncommitted
              ? 'integrationUncommitted'
              : 'integrationUnavailable'
        )
      else if (reply.graph && reply.graph.graphRevision > (graph?.graphRevision ?? 0)) show(reply)
      return reply
    }, 'integrationUnavailable')
  const siteAction: import('./ExecutionSite').SiteAction = (method, body) =>
    run(async id => {
      if (method !== 'team/site/read') return mutate(id, method, body)
      const reply = await invoke(method, body)
      if (!current(id)) return
      if (reply.refused)
        setIssue(
          reply.siteBusy ? 'siteBusy' : reply.siteChanged ? 'siteChanged' : 'siteUnavailable'
        )
      return reply
    }, 'siteUnavailable')
  const suggest = (nodes: TeamNode[], title: string) =>
    run(async id => {
      if (!active || !caps?.suggest || caps.executor !== 'native' || nodes.some(missingSource))
        throw Error('TEAM_SOURCE_UNAVAILABLE')
      const reply = await invoke('team/plan/suggest', {
        title,
        nodes,
        requestId: createRandomUuid(),
      })
      if (!current(id)) return
      if (reply.refused && reply.planningRefusal) return { planningRefusal: reply.planningRefusal }
      if (!reply.nodes || !reply.order) throw Error('TEAM_SUGGESTION_UNCONFIRMED')
      return { nodes: reply.nodes, order: reply.order }
    }, 'suggestionUnknown')
  const checkDraft = async (latest: TeamGraph) => {
    if (
      !deferred ||
      !caps?.plan ||
      !graph ||
      isFollowup(graph) ||
      isFollowup(latest) ||
      latest.state !== 'draft' ||
      latest.attempts.length ||
      latest.resultId ||
      latest.stopRequested ||
      !latest.nodes.every(reservedMember) ||
      !projectCanRun(latest)
    )
      return
    const turn = await requestLocalExecutor<ProjectTurn>(
      'runtime.teamProjects',
      {
        ...root,
        action: 'executionStatus',
        graphId: latest.graphId,
        graphRevision: latest.graphRevision,
      },
      { signal: AbortSignal.timeout(18000) }
    )
    return editForComparison(latest, turn, pausedEdit)
  }
  const submit = (nodes: TeamNode[], title: string, save: boolean) =>
    run(async id => {
      if (save && conflict) return
      if (!active || nodes.some(missingSource)) throw Error('TEAM_SOURCE_UNAVAILABLE')
      const validation = await invoke('team/plan/validate', { nodes })
      if (!current(id)) return
      if (!validation.valid || !validation.order) throw Error('TEAM_GRAPH_INVALID')
      if (save && merged && graph) {
        const verified = await checkDraft(graph).catch(() => undefined)
        if (!current(id)) return
        if (
          !verified ||
          verified.paused?.runRevision !== pausedEdit?.runRevision ||
          verified.paused?.canReviseLayout !== pausedEdit?.canReviseLayout ||
          verified.paused?.locked.some(key => !pausedEdit?.locked.includes(key))
        ) {
          setConflict(true)
          setIssue('staleDraft')
          return
        }
      }
      if (save)
        await mutate(id, 'team/plan/save', {
          nodes,
          title,
          ...(graph && editing !== 'copy'
            ? { graphId: graph.graphId, graphRevision: graph.graphRevision }
            : {}),
        })
      return validation.order
    }, 'invalid')
  const compareDraft = () =>
    run(async id => {
      if (!graph || !conflict || !editing) return
      setComparison(undefined)
      const fresh = await invoke('team/read', { graphId: graph.graphId })
      if (!current(id)) return
      const latest = fresh.graph
      if (
        fresh.refused ||
        !latest ||
        latest.graphId !== graph.graphId ||
        latest.threadId !== threadId ||
        latest.workId !== workId ||
        !Number.isSafeInteger(latest.graphRevision) ||
        latest.graphRevision < (conflict === true ? graph.graphRevision : conflict.graphRevision)
      )
        throw Error('TEAM_GRAPH_MISSING')
      const access = await checkDraft(latest).catch(() => undefined)
      if (!current(id)) return
      setConflict(latest)
      setComparison(access)
    }, 'recheckFailed')
  const adoptMerge = () => {
    if (!isCurrent() || !active || !conflict || conflict === true || !comparison) return false
    setGraph(conflict)
    setPausedEdit(comparison.paused)
    setComparison(undefined)
    setConflict(undefined)
    setMerged(true)
    return true
  }
  const confirm = () =>
    run(async id => {
      if (!confirmation || confirmation.graph !== graph || !graph) return
      const { action, attempt } = confirmation
      if (action === 'stop') {
        if (canProtect && stoppableReport(graph) && !stops.confirm(reportTarget(graph, receipt)))
          setIssue('recheckFailed')
        return
      }
      const launches = ['start', 'retry', 'resume'].includes(action)
      if (launches && caps?.executorInfo && !confirmation.executor?.token) return
      const reportBasis =
        action === 'pause' && caps?.reportPolicy && workId.startsWith('team-project-')
          ? reportTarget(graph, receipt).basis
          : null
      const version = {
        ...(reportBasis && { reportBasis }),
        graphId: graph.graphId,
        graphRevision: graph.graphRevision,
        ...(launches &&
          caps?.reportPolicy &&
          workId.startsWith('team-project-') &&
          (action === 'start' ? confirmation.strict : graph.strict) && { strict: true }),
        ...(launches && confirmation.executor?.token
          ? { executorToken: confirmation.executor.token }
          : {}),
      }
      if (action === 'start') await mutate(id, 'team/start', version)
      else if (action === 'retry' && attempt && canRetry(attempt) && activeAttempt(graph, attempt))
        await mutate(id, 'team/retry', {
          ...version,
          nodeId: attempt.nodeId,
          attemptId: attempt.attemptId,
        })
      else if (action === 'approve' || action === 'reject') {
        if (confirmation.complete && (action !== 'approve' || !canComplete)) return
        if (inspected && graph.resultId)
          await mutate(id, 'team/review/record', {
            ...version,
            action: confirmation.complete ? 'approve_and_complete' : action,
            resultId: graph.resultId,
          })
      } else if (action !== 'retry') await mutate(id, 'team/control', { ...version, action })
    })
  const trigger = useRef<HTMLButtonElement>(null)
  const cancelDecision = () => {
    setConfirmation(undefined)
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }))
  }
  const inspectExecutor = (action?: Action, attempt?: TeamAttempt) =>
    run(async id => {
      if (!graph || !caps?.executorInfo || !active) return
      const reply = await invoke('team/executor/read', { graphId: graph.graphId })
      if (!current(id)) return
      const view = reply.executor
      if (
        reply.refused ||
        !view ||
        view.graphId !== graph.graphId ||
        view.graphRevision !== graph.graphRevision
      ) {
        setIssue('executorChanged')
        return
      }
      if (view.status !== 'configured') {
        const message =
          view.status === 'unauthorized' && view.program === 'native'
            ? 'routeUnavailable'
            : view.status
        setExecutorIssue({ graph, message })
        return
      }
      if (!action || !view.token || caps.executor !== view.program || !caps.run) {
        setIssue('executorChanged')
        return
      }
      setConfirmation({ action, attempt, graph, executor: view })
    }, 'executorChanged')
  const actionButton = (action: Action, attempt?: TeamAttempt) => {
    const Icon = actionIcons[action]
    return (
      <Button
        variant={
          directProject && action === 'start'
            ? 'outline'
            : ['start', 'approve', 'resume'].includes(action)
              ? 'default'
              : action === 'stop'
                ? 'ghost'
                : action === 'reject'
                  ? 'destructive'
                  : 'outline'
        }
        size="sm"
        className={actionClass}
        disabled={
          (action === 'stop' ? !canProtect : !active) ||
          !!confirmation ||
          (['start', 'retry', 'resume'].includes(action) &&
            !!workspaceExecution &&
            (activity === 'active' || activity === 'checking'))
        }
        onClick={event => {
          trigger.current = event.currentTarget
          if (caps?.executorInfo && ['start', 'resume', 'retry'].includes(action))
            void inspectExecutor(action, attempt)
          else if (graph) setConfirmation({ action, attempt, graph })
        }}
      >
        <Icon aria-hidden="true" />
        {t(directProject && action === 'start' ? 'team.workspaceRun.report' : 'team.' + action)}
      </Button>
    )
  }
  const revision = graph ? t('team.revision', { revision: graph.graphRevision }) : ''
  const itemState = graph?.state
  const requiresIntegration = receipt?.method.startsWith('team/integration/') === true
  const progress = graph ? projectProgress(graph) : undefined
  const exhausted =
    graph?.state === 'failed' &&
    (graph.attempts.length >= 96 ||
      graph.attempts.some(
        attempt =>
          attempt.generation >= 3 &&
          ['cancelled', 'superseded', 'failed'].includes(attempt.state) &&
          activeAttempt(graph, attempt)
      ))
  const canRetry = (attempt: TeamAttempt) =>
    graph?.state === 'failed' &&
    graph.attempts.length < 96 &&
    (caps?.reportRecovery || !exhausted) &&
    attempt.generation < 3 &&
    attempt.state === 'failed'
  const labels = new Map(
    graph?.nodes.map((node, index) => [
      node.nodeId,
      node.title || findSource(node)?.title || t('team.nodeNumber', { index: index + 1 }),
    ])
  )
  const detail = graph && !editing
  const initial = !graphs && !graph && !editing
  const closeDraft = () => {
    if (conflict && conflict !== true) show({ graph: conflict })
    else setEditing(false)
    setIssue(undefined)
    setPausedEdit(undefined)
    setConflict(undefined)
    setComparison(undefined)
    setMerged(false)
  }
  const copyExisting =
    graph &&
    !archived &&
    !root.workId.startsWith('team-project-') &&
    graph.nodes.every(node => node.scopeRef == null && !!findSource(node))
  const canCopy =
    graph &&
    !isFollowup(graph) &&
    issue !== 'independentReviewRequired' &&
    graph.nodes.length > 0 &&
    (copyProject || copyExisting)
  const stoppedDispatch = !!graph?.stopRequested && graph.state === 'needs_reconciliation'
  const canRun = !archived && caps?.run && !stoppedDispatch
  const copyDraft =
    graph && editing === 'copy'
      ? {
          title: t('team.copyTitle', { title: graph.title.slice(0, 240) }),
          nodes: graph.nodes.map(
            ({ nodeId, workId, sourceThreadId, dependsOn, title, priority }) => ({
              nodeId,
              workId,
              sourceThreadId,
              dependsOn: [...dependsOn],
              ...(title ? { title } : {}),
              ...(priority ? { priority } : {}),
            })
          ),
        }
      : undefined
  const isDetached = (caps?.read || caps?.textQueue) && !caps.attached
  const noTeamAccess = !caps?.read && !caps?.textQueue && !pending
  const focused = focusMode && !!caps?.read && !initial
  const toggleFocus = () => {
    setFocusMode(!focused)
    requestAnimationFrame(() => {
      const button = focusButton.current
      button?.focus({ preventScroll: true })
      button?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    })
  }
  return (
    <section
      className={
        styles.panel +
        (noTeamAccess
          ? ' space-y-3 py-6 text-sm'
          : ' workbench-card space-y-4 text-sm text-text-primary')
      }
      aria-busy={busy}
      data-testid="team-work"
      data-focused={focused}
      onKeyDown={event => {
        if (
          !focused ||
          event.key !== 'Escape' ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          (event.target instanceof HTMLElement &&
            event.target.closest('input, textarea, select, [role="combobox"], [role="dialog"]'))
        )
          return
        event.preventDefault()
        event.stopPropagation()
        toggleFocus()
      }}
    >
      {noTeamAccess && (
        <p role="status" className="text-text-secondary">
          {t(
            initialGraph || initialGraphs
              ? caps || issue
                ? 'team.updateHost'
                : 'team.loadingProjects'
              : 'board.workDetailsUnavailable'
          )}
        </p>
      )}
      {(caps?.read || caps?.textQueue || issue) && (
        <header className={styles.toolbar}>
          {caps?.read && initial && (
            <Button
              size="sm"
              variant="outline"
              className={actionClass}
              disabled={busy}
              onClick={() => void refresh()}
            >
              <ProjectNetworkIcon aria-hidden="true" />
              {t('team.entry')}
              <ChevronRight aria-hidden="true" />
            </Button>
          )}
          {detail && !initialGraph && (
            <Button
              variant="ghost"
              className={actionClass + ' -ml-2 px-2'}
              size="sm"
              disabled={busy}
              onClick={() => void refresh()}
            >
              <ArrowLeft aria-hidden="true" />
              {t('team.list')}
            </Button>
          )}
          {!initial && !detail && (
            <h2 className="flex min-w-0 items-center gap-2 text-lg font-semibold">
              <ProjectFilesIcon className="size-5 shrink-0" aria-hidden="true" />
              {editing
                ? graph && editing !== 'copy'
                  ? t('team.edit')
                  : t('team.new')
                : t('team.entry')}
            </h2>
          )}
          <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-1">
            {caps?.read && (
              <span className="inline-flex items-center gap-1.5 text-xs text-text-secondary">
                <ProjectBoundaryIcon className="size-3.5 shrink-0" aria-hidden="true" />
                {t('team.privacy')}
              </span>
            )}
            {caps?.read && !initial && (
              <Button
                ref={focusButton}
                size="sm"
                variant="ghost"
                className={actionClass + ' px-2'}
                aria-pressed={focused}
                onClick={toggleFocus}
              >
                {focused ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
                {t(focused ? 'team.back' : 'team.focus')}
              </Button>
            )}
            {!editing && (graphs || graph || issue || isDetached) && (
              <Button
                size="sm"
                variant="ghost"
                className={actionClass + ' -mr-2 px-2'}
                disabled={busy || stopping || confirmPendingStop}
                onClick={() => void refresh(graph?.graphId)}
              >
                <RefreshCw aria-hidden="true" className={busy ? 'animate-spin' : ''} />
                {t('team.refresh')}
              </Button>
            )}
          </div>
        </header>
      )}
      {isDetached && (
        <Notice>
          <div className={styles.toolbar}>
            <p className="min-w-0">{t('team.attach')}</p>
            <Button
              size="sm"
              variant="outline"
              className={actionClass}
              onClick={() => open(selected)}
            >
              {t('team.original')}
              <ArrowUpRight aria-hidden="true" />
            </Button>
          </div>
        </Notice>
      )}
      {!graph && receipt && !pending && (
        <References
          items={{ request: receipt.requestId, graph: receipt.graphId }}
          label={t('team.receipt') + ' · ' + displayState(receipt.state)}
        />
      )}
      {issue && !pending && <Notice alert>{t('team.' + issue)}</Notice>}
      {stopStatus && (
        <Notice alert={stopStatus.stage !== 'accepted' && stopStatus.stage !== 'ended'}>
          <div className={styles.toolbar}>
            <span>{t('team.reportStop.' + stopStatus.stage)}</span>
            {(pending || receipt?.requestId !== stopStatus.requestId) && (
              <References
                items={{ request: stopStatus.requestId, graph: stopStatus.operation?.graphId }}
              />
            )}
            {stopStatus.stage === 'offline' && (
              <Button
                size="sm"
                variant="outline"
                className={actionClass}
                disabled={busy || !caps?.run || !caps.attached || archived}
                onClick={() => stops.retry()}
              >
                <RefreshCw aria-hidden />
                {t('team.reportStop.check')}
              </Button>
            )}
          </div>
        </Notice>
      )}
      {pendingTarget &&
        canProtect &&
        stopStatus?.stage !== 'accepted' &&
        stopStatus?.stage !== 'ended' &&
        (confirmPendingStop ? (
          <Decision
            label={t('team.confirm')}
            heading={t('team.reportStop.protect')}
            icon={Square}
            description={t('team.reportStop.confirm', {
              target: selected.board?.targetLabel || serverId,
            })}
            danger
            onCancel={() => setConfirmPendingStop(false)}
            onConfirm={() => {
              setConfirmPendingStop(false)
              if (isCurrent() && !stops.confirm(pendingTarget)) setIssue('recheckFailed')
            }}
          >
            <References
              items={
                'pending' in pendingTarget
                  ? { request: pendingTarget.pending.requestId }
                  : { graph: pendingTarget.graphId }
              }
            />
          </Decision>
        ) : (
          <Button
            size="sm"
            variant="outline"
            className={actionClass}
            onClick={() => setConfirmPendingStop(true)}
          >
            <Square aria-hidden />
            {t('team.reportStop.protect')}
          </Button>
        ))}
      {pending && !busy && (
        <Notice alert>
          <div className={styles.toolbar}>
            <span>{t(issue === 'recheckFailed' ? 'team.recheckFailed' : 'team.unknown')}</span>
            <References items={{ request: pending.requestId }} />
            <Button
              size="sm"
              variant="outline"
              className={actionClass}
              disabled={stopping || confirmPendingStop}
              onClick={() => void reconcile()}
            >
              <RefreshCw aria-hidden="true" />
              {t('team.recheck')}
            </Button>
          </div>
        </Notice>
      )}
      {issue === 'assignmentPending' &&
        editing === true &&
        !archived &&
        caps?.assignment &&
        caps.attached &&
        graph &&
        graph.workId === workId &&
        graph.threadId === threadId && (
          <TeamAssignments
            key={'recovery:' + graph.graphId + ':' + graph.graphRevision}
            root={root}
            graph={graph}
            recoveryOnly
            active={active && !confirmation}
            current={isCurrent}
          />
        )}
      {caps?.read && editing && (
        <ProjectDraft
          graph={copyDraft ?? graph}
          paused={pausedEdit}
          conflict={conflict}
          merged={merged}
          merge={comparison && { ...comparison, adopt: adoptMerge }}
          compare={() => void compareDraft()}
          copyChanges={
            copyProject && graph && conflict && conflict !== true && !isFollowup(conflict)
              ? (nodes, title) => copyProject({ ...graph, nodes, title })
              : undefined
          }
          deferred={deferred}
          policy={caps.policy}
          native={caps.executor === 'native'}
          choices={candidates}
          emptyChoices={emptyChoices}
          suggest={caps.suggest && caps.executor === 'native' ? suggest : undefined}
          submit={submit}
          busy={!active}
          close={closeDraft}
        />
      )}
      {caps?.read && graphs && !graph && !editing && (
        <div
          className={
            graphs.length ? 'space-y-4' : 'flex flex-col items-center gap-3 py-6 text-center'
          }
        >
          {!graphs.length && (
            <>
              <span className="grid size-11 place-items-center rounded-xl bg-surface">
                <ProjectShelfIcon className="size-6 text-text-secondary" aria-hidden="true" />
              </span>
              <div className="space-y-1">
                <p className="text-base font-medium">{t('team.empty')}</p>
                {caps.plan && (
                  <p className="max-w-md text-sm text-text-secondary">{t('team.emptyHint')}</p>
                )}
              </div>
            </>
          )}
          {!!graphs.length && (
            <ul className="divide-y divide-text-primary/5 border-y border-text-primary/10">
              {graphs.map(item => (
                <li key={item.graphId}>
                  <Button
                    className="h-auto min-h-11 w-full min-w-0 flex-wrap justify-start gap-3 whitespace-normal px-2 py-3 text-left"
                    size="sm"
                    aria-label={item.title}
                    disabled={busy}
                    variant="ghost"
                    onClick={() => void refresh(item.graphId)}
                  >
                    <ProjectNetworkIcon aria-hidden="true" />
                    <span className="min-w-0 flex-1 basis-40 space-y-1">
                      <span className="block text-base font-medium text-text-primary">
                        {projectHeading(item)}
                      </span>
                      <span className="block text-xs font-normal text-text-secondary">
                        {t('team.taskCount', { count: item.nodes.length })} ·{' '}
                        {t('team.revision', { revision: item.graphRevision })}
                      </span>
                    </span>
                    <GraphState state={item.state} label={displayState(item.state)} />
                    <ChevronRight aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {caps.plan && !archived && (
            <div className={styles.actions}>
              <Button
                size="sm"
                className={actionClass}
                disabled={!active}
                onClick={() => setEditing(true)}
              >
                <Plus aria-hidden="true" />
                {t('team.new')}
              </Button>
            </div>
          )}
        </div>
      )}
      {caps?.read && graph && !editing && (
        <>
          <h2 className={styles.titleRow}>
            <span className="text-heading-md font-semibold tracking-tight">
              {projectHeading(graph)}
            </span>
            {!noReports && (
              <GraphState
                state={graph.state}
                label={
                  directProject
                    ? t('team.workspaceRun.reportState', { state: displayState(graph.state) })
                    : displayState(graph.state)
                }
              />
            )}
            <span className="text-xs font-normal text-text-secondary">{revision}</span>
          </h2>
          {!archived && (
            <CoordinationControls
              session={session}
              saved={graph}
              allowPriority={!!caps.policy && deferred}
            />
          )}
          {!archived && !noReports && <CoordinationAdvice graph={graph} labels={labels} />}
          {onOpenExecution && workspaceExecution && (
            <ProjectExecution
              onEditable={setEditable}
              onActivity={setActivity}
              key={graph.graphId + ':' + graph.graphRevision}
              root={root}
              graph={graph}
              active={active && !confirmation}
              open={onOpenExecution}
              current={isCurrent}
            />
          )}
          {graph.nodes.length > 1 && (
            <TaskDependencyGraph
              nodes={graph.nodes.map(node => ({
                nodeId: node.nodeId,
                title: labels.get(node.nodeId) ?? '',
                dependsOn: node.dependsOn,
              }))}
            />
          )}
          {caps.assignment && (
            <TeamAssignments
              key={'assignments:' + graph.graphId + ':' + graph.graphRevision}
              root={root}
              graph={graph}
              archived={archived}
              active={canRead && caps.attached && !confirmation}
              current={isCurrent}
            />
          )}
          <ProjectWorkspace
            key={graph.graphId}
            root={root}
            graph={graph}
            active={active && !confirmation}
            knowledge={!archived && caps.knowledge}
            localCheck={!archived && caps.localCheck}
            labels={labels}
            outputs={inspected ? outputs : undefined}
            isCurrent={isCurrent}
            onRefresh={() => void refresh(graph.graphId)}
            readProgress={readProgress}
            events={caps.events}
            siteAction={!archived && caps.site ? siteAction : undefined}
            integrationAction={!archived && caps.integration ? integrationAction : undefined}
            capacityAction={!archived && caps.capacity ? capacityAction : undefined}
            peerCheck={!archived && caps.peerCheck}
            notebook={!archived && directProject && caps.notebook}
            libraryAction={!archived && caps.library ? libraryAction : undefined}
            feedback={!archived && caps.feedback}
            deliveryDraft={caps.deliveryDraft}
            onLeaveOverview={() => setConfirmation(undefined)}
          >
            <div className={noReports ? styles.awaitingReport : styles.overview}>
              {!noReports && progress && (
                <ProgressSummary counts={progress.counts} filter={filter} onFilter={setFilter} />
              )}
              {graph.state === 'paused' && receipt?.method === 'team/site/take' && (
                <Notice>{t('team.siteHeld')}</Notice>
              )}
              {requiresIntegration && itemState === 'waiting_review' && (
                <Notice>{t('team.integrationBlocked')}</Notice>
              )}
              {exhausted && (
                <p role="status" className="text-sm text-text-secondary">
                  {t('team.attemptLimit')}
                </p>
              )}
              {noReports ? (
                <p className="min-w-0 text-sm text-text-secondary">
                  {t('team.workspaceRun.reportHint')}
                </p>
              ) : (
                <section className={styles.tasks}>
                  <div className={styles.toolbar}>
                    <h3 className="flex items-center gap-2 text-base font-semibold">
                      <ProjectNetworkIcon
                        aria-hidden="true"
                        className="size-4 text-text-secondary"
                      />
                      {inspected
                        ? t('team.taskList')
                        : t(directProject ? 'team.workspaceRun.reportTasks' : 'team.nodes')}
                      <span className="text-xs font-normal tabular-nums text-text-secondary">
                        {graph.nodes.length}
                      </span>
                    </h3>
                    {filter && (
                      <Button
                        className={actionClass}
                        variant="secondary"
                        size="sm"
                        onClick={() => setFilter(undefined)}
                      >
                        {t('team.progress.' + filter)}
                        <X aria-hidden="true" />
                        <span className="sr-only">{t('team.all')}</span>
                      </Button>
                    )}
                  </div>
                  {filter && !progress?.rows.some(row => row.stage === filter) && (
                    <p role="status" className="py-6 text-sm text-text-secondary">
                      {t('team.emptyFilter')}
                    </p>
                  )}
                  <ol className={styles.steps}>
                    {progress?.rows.map(({ node, attempt, stage }, index) => {
                      if (filter && stage !== filter) return null
                      const source = findSource(node)
                      const output = inspected && outputs?.find(row => row.nodeId === node.nodeId)
                      const blockedBy =
                        stage === 'blocked' && !attempt
                          ? node.dependsOn.filter(id => {
                              const parent = progress.rows.find(row => row.node.nodeId === id)
                              return (
                                parent?.attempt?.state === 'failed' ||
                                parent?.attempt?.state === 'uncertain'
                              )
                            })
                          : []
                      return (
                        <li className={styles.step} key={node.nodeId}>
                          <span aria-hidden="true" className={styles.number + ' text-xs'}>
                            {String(index + 1).padStart(2, '0')}
                          </span>
                          <div className={styles.stepContent}>
                            <div className={styles.stepHead}>
                              <div className="min-w-0 space-y-1">
                                <div className="flex min-h-7 min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                                  <h4 className="min-w-0 text-base font-medium">
                                    {labels.get(node.nodeId)}
                                  </h4>
                                  <NodeStatus stage={stage} attempt={attempt} />
                                  <PolicyLabel node={node} source={source} />
                                </div>
                                <p className="text-xs text-text-secondary">
                                  {node.dependsOn.length
                                    ? t('team.depends') +
                                      ' · ' +
                                      node.dependsOn.map(id => labels.get(id)).join(', ')
                                    : t('team.noDependencies')}
                                </p>
                                {caps.execution &&
                                  attempt?.state === 'uncertain' &&
                                  attempt.uncertainty && (
                                    <p className="text-sm text-text-secondary">
                                      {t('team.uncertainty.' + attempt.uncertainty)}
                                    </p>
                                  )}
                                {attempt?.reportFailure && attempt.state === 'failed' && (
                                  <p className="text-sm text-text-secondary">
                                    {t('team.report.failure.' + attempt.reportFailure)}
                                  </p>
                                )}
                                {!!blockedBy.length && (
                                  <p className="text-sm text-text-secondary">
                                    {t('team.report.blockedBy', {
                                      names: blockedBy.map(id => labels.get(id)).join(', '),
                                    })}
                                  </p>
                                )}
                              </div>
                              <div className={styles.inline}>
                                {canRun &&
                                  attempt &&
                                  canRetry(attempt) &&
                                  actionButton('retry', attempt)}
                                {source ? (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className={
                                      actionClass + ' px-2 text-text-secondary hover:underline'
                                    }
                                    onClick={() => open(source)}
                                  >
                                    {t('team.original')}
                                  </Button>
                                ) : !reservedMember(node) ? (
                                  <span className="text-xs text-text-secondary">
                                    {t('team.missing')}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                            {!output && caps.artifactRead && attempt?.state === 'verified' && (
                              <ReportPreview
                                graph={graph}
                                attempt={attempt}
                                label={labels.get(node.nodeId)!}
                                current={isCurrent}
                                disabled={!canRead || !!confirmation}
                                read={() =>
                                  invoke('team/artifact/read', {
                                    graphId: graph.graphId,
                                    graphRevision: graph.graphRevision,
                                    nodeId: attempt.nodeId,
                                    attemptId: attempt.attemptId,
                                    generation: attempt.generation,
                                  })
                                }
                              />
                            )}
                            {output && (
                              <article className={styles.output}>
                                <h5 className="flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                                  {t('team.output')}
                                </h5>
                                <p className="max-h-80 min-w-0 select-text overflow-y-auto whitespace-pre-wrap text-base leading-relaxed [overflow-wrap:anywhere]">
                                  {output.text}
                                </p>
                              </article>
                            )}
                          </div>
                        </li>
                      )
                    })}
                  </ol>
                </section>
              )}
              <div className={styles.meta + ' ' + styles.identifiers}>
                <References
                  primary
                  items={{
                    graph: graph.graphId,
                    thread: graph.threadId,
                    work: graph.workId,
                    result: graph.resultId,
                    request: receipt?.requestId,
                  }}
                  label={
                    t('team.refs.show') +
                    (receipt ? ' · ' + t('team.receipt') + ' ' + displayState(receipt.state) : '')
                  }
                />
                {!noReports && (
                  <details className="group/history min-w-0 max-w-full text-xs text-text-secondary">
                    <summary className="inline-flex min-h-8 cursor-pointer list-none items-center gap-1.5 rounded-md hover:text-text-primary">
                      <History aria-hidden="true" className="size-3.5" />
                      {t('team.attemptsCount', { count: graph.attempts.length })}
                      <ChevronDown
                        aria-hidden="true"
                        className="size-3.5 transition-transform group-open/history:rotate-180"
                      />
                    </summary>
                    <ol className="min-w-0 space-y-3 border-l border-border pl-3">
                      {graph.nodes.map(node => (
                        <li key={node.nodeId} className="min-w-0 space-y-1">
                          <p className="font-medium text-text-primary">{labels.get(node.nodeId)}</p>
                          <References
                            items={{
                              node: node.nodeId,
                              thread: reservedMember(node) ? undefined : node.sourceThreadId,
                              work: reservedMember(node) ? undefined : node.workId,
                            }}
                          />
                          {graph.attempts
                            .filter(a => a.nodeId === node.nodeId)
                            .map(a => (
                              <div className="min-w-0" key={a.attemptId}>
                                <p>
                                  {t('team.attempt', { generation: a.generation })} ·{' '}
                                  {displayState(a.state)}
                                  {a.reportFailure &&
                                    ' · ' + t('team.report.failure.' + a.reportFailure)}
                                </p>
                                {caps.execution && a.execution && (
                                  <div className="flex flex-wrap gap-x-3 text-xs text-text-secondary">
                                    <span className="min-w-0 break-all">
                                      {a.execution.adapter === 'codex' ? 'Codex' : 'Claude Code'} ·{' '}
                                      {a.execution.model}
                                    </span>
                                    <span>
                                      {a.execution.usage
                                        ? t('team.observedTokens', a.execution.usage)
                                        : t('team.unknownTokens')}
                                    </span>
                                  </div>
                                )}
                                <code className="block min-w-0 select-text break-all">
                                  {a.attemptId}
                                </code>
                              </div>
                            ))}
                        </li>
                      ))}
                    </ol>
                  </details>
                )}
              </div>
              <div className={styles.controls}>
                {copyProject &&
                  canCopy &&
                  !canAdjust &&
                  (graph.state === 'needs_reconciliation' ||
                    (!!workspaceExecution &&
                      (activity === 'submitted' || activity === 'active'))) && (
                    <p className="text-sm text-text-secondary">{t('team.changes.useCopy')}</p>
                  )}
                {graph.state === 'needs_reconciliation' && (
                  <Notice>
                    <p>{t(stoppedDispatch ? 'team.report.stopped' : 'team.report.uncertain')}</p>
                    <Button
                      data-testid="team-recheck-reports"
                      size="sm"
                      className={actionClass + ' mt-2'}
                      variant="outline"
                      disabled={busy || !!confirmation || !!pending}
                      onClick={() => void refresh(graph.graphId)}
                    >
                      <RefreshCw aria-hidden />
                      {t('team.report.check')}
                    </Button>
                  </Notice>
                )}
                {executorIssue?.graph === graph && (
                  <Notice alert>{t('team.executorStatus.' + executorIssue.message)}</Notice>
                )}
                <div className={styles.commands} hidden={!!confirmation}>
                  {caps.plan && canCopy && (
                    <Button
                      data-testid="team-copy-project"
                      size="sm"
                      variant="outline"
                      className={actionClass}
                      disabled={!(copyProject ? canRead : active) || !!confirmation}
                      onClick={() => (copyProject ? copyProject(graph) : setEditing('copy'))}
                    >
                      <Copy aria-hidden="true" />
                      {t('team.duplicate')}
                    </Button>
                  )}
                  {caps.plan &&
                    !archived &&
                    itemState === 'draft' &&
                    (!workspaceExecution || activity !== 'submitted' || canAdjust) && (
                      <Button
                        data-testid="team-adjust-plan"
                        size="sm"
                        variant="outline"
                        className={actionClass}
                        disabled={
                          !active ||
                          !!confirmation ||
                          (!!workspaceExecution && activity !== 'idle' && !canAdjust)
                        }
                        onClick={() => {
                          setPausedEdit(canAdjust ? editable : undefined)
                          setEditing(true)
                        }}
                      >
                        <SquarePen aria-hidden="true" />
                        {t(canAdjust ? 'team.changes.adjust' : 'team.edit')}
                      </Button>
                    )}
                  {caps.executorInfo &&
                    !archived &&
                    !caps.run &&
                    ['draft', 'paused', 'failed'].includes(graph.state) && (
                      <Button
                        size="sm"
                        variant="outline"
                        className={actionClass}
                        disabled={!active || !!confirmation}
                        onClick={() => void inspectExecutor()}
                      >
                        <ExecutionPlanIcon aria-hidden />
                        {t('team.checkExecutor')}
                      </Button>
                    )}
                  {canRun && itemState === 'draft' && actionButton('start')}
                  {canRun && itemState === 'running' && actionButton('pause')}
                  {canRun &&
                    itemState === 'paused' &&
                    receipt?.method !== 'team/site/take' &&
                    actionButton('resume')}
                  {canRun &&
                    [
                      'running',
                      'paused',
                      'waiting_review',
                      'failed',
                      'needs_reconciliation',
                    ].includes(graph.state) &&
                    actionButton('stop')}
                  {caps.review &&
                    ['waiting_review', 'completed'].includes(graph.state) &&
                    graph.resultId &&
                    (inspected ? (
                      !archived &&
                      itemState === 'waiting_review' && (
                        <>
                          {actionButton('reject')}
                          {!requiresIntegration &&
                            !(caps.feedback && isFollowup(graph)) &&
                            actionButton('approve')}
                        </>
                      )
                    ) : (
                      <Button
                        size="sm"
                        variant="default"
                        className={actionClass}
                        disabled={busy || !!confirmation || !!pending}
                        onClick={() => void refresh(graph.graphId, true)}
                      >
                        <ProjectEvidenceIcon aria-hidden="true" />
                        {t('team.inspect')}
                      </Button>
                    ))}
                </div>
                {confirmation?.graph === graph && (
                  <Decision
                    label={t('team.confirm')}
                    icon={actionIcons[confirmation.action]}
                    heading={
                      <>
                        {t('team.' + confirmation.action)} · {graph.title} · {revision}
                        {confirmation.attempt && ' · ' + labels.get(confirmation.attempt.nodeId)}
                      </>
                    }
                    description={t(
                      confirmation.action === 'approve' || confirmation.action === 'reject'
                        ? 'team.confirmReview'
                        : confirmation.action === 'stop' || confirmation.action === 'pause'
                          ? confirmation.action === 'stop'
                            ? 'team.confirmStop'
                            : 'team.confirmPause'
                          : caps.executor === 'claude' || caps.executor === 'codex'
                            ? 'team.confirmExternal'
                            : 'team.confirmRun',
                      {
                        target: selected.board?.targetLabel || serverId,
                        executor: caps.executor === 'claude' ? 'Claude Code' : 'Codex',
                      }
                    )}
                    danger={confirmation.action === 'reject' || confirmation.action === 'stop'}
                    disabled={confirmation.action === 'stop' ? !canProtect : !active}
                    onConfirm={() => void confirm()}
                    onCancel={cancelDecision}
                  >
                    {confirmation.action === 'start' &&
                      caps?.reportPolicy &&
                      workId.startsWith('team-project-') && (
                        <label className="flex items-start gap-2 text-sm">
                          <input
                            type="checkbox"
                            className="mt-1"
                            checked={confirmation.strict === true}
                            onChange={event =>
                              setConfirmation({
                                ...confirmation,
                                strict: event.currentTarget.checked,
                              })
                            }
                          />
                          {t('team.strictReports')}
                        </label>
                      )}
                    {graph.strict && ['resume', 'retry'].includes(confirmation.action) && (
                      <Notice alert>{t('team.strictReportResume')}</Notice>
                    )}
                    {confirmation.executor && (
                      <div className="min-w-0 space-y-2">
                        <p className="text-xs font-medium text-text-secondary">
                          {confirmation.executor.program === 'native'
                            ? 'KCoder'
                            : confirmation.executor.program === 'codex'
                              ? 'Codex'
                              : 'Claude Code'}{' '}
                          ·{' '}
                          {confirmation.executor.platform === 'linux'
                            ? 'Linux'
                            : confirmation.executor.platform === 'macos'
                              ? 'macOS'
                              : confirmation.executor.platform === 'windows'
                                ? 'Windows'
                                : confirmation.executor.platform}
                        </p>
                        <dl className={styles.modelList}>
                          {confirmation.executor.models.map(model => (
                            <div
                              key={model.nodeId}
                              className="grid min-w-0 content-start gap-0.5 rounded-lg border border-text-primary/10 bg-background px-3 py-2"
                            >
                              <dt className="text-xs text-text-secondary">
                                {labels.get(model.nodeId)}
                              </dt>
                              <dd className="select-text break-all text-sm font-medium">
                                {model.provider} · {model.model}
                              </dd>
                            </div>
                          ))}
                        </dl>
                        {confirmation.executor.program !== 'native' && (
                          <p className="text-xs text-text-secondary">
                            {t('team.checkBeforeExternal')}
                          </p>
                        )}
                      </div>
                    )}
                    {canComplete && confirmation.action === 'approve' && (
                      <div className="space-y-1 py-2">
                        <label className="flex min-h-8 cursor-pointer items-center gap-2 text-sm font-medium">
                          <input
                            type="checkbox"
                            checked={!!confirmation.complete}
                            onChange={event =>
                              setConfirmation({ ...confirmation, complete: event.target.checked })
                            }
                          />
                          {t('team.completeRoot', { name: selected.title })}
                        </label>
                        <p className="text-xs leading-relaxed text-text-secondary">
                          {t('team.completeRootHint')}
                        </p>
                      </div>
                    )}
                    <References
                      items={{
                        graph: graph.graphId,
                        work: graph.workId,
                        result: graph.resultId,
                        attempt: confirmation.attempt?.attemptId,
                      }}
                    />
                  </Decision>
                )}
              </div>
            </div>
          </ProjectWorkspace>
        </>
      )}
      {caps?.textQueue &&
        caps.attached &&
        selected.board?.work &&
        !editing &&
        !graph &&
        !graphs && <WorkRequirement root={root} work={selected.board.work} isCurrent={isCurrent} />}
    </section>
  )
}
