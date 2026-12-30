import { useEffect, useRef, useState } from 'react'
import { StableLabel } from '@/components/ui/stable-content'
import { ArrowLeft, Check, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { PageContent } from '@/components/ui/page-content'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { useTranslation } from '@/hooks/useTranslation'
import {
  captureAccountContextRevision,
  listenAccountContextChanges,
} from '@/kcoder/accountContextEvents'
import { requestLocalExecutor } from '@/host/localExecutor'
import { createRandomUuid } from '@/lib/random-id'
import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import type {
  ProjectPlan,
  ProjectTask,
  ProjectArchiveReply,
  ProjectList,
  ProjectRow,
  OpenProject,
} from '@/kcoder/gateway/runtime/teamProjects'
import type { TaskWorkspaceThreadChoice } from '../NativeTaskWorkspace'
import { TeamProjectPanel } from './TeamGraph'
import { ProjectListItem } from './ProjectArchive'
import {
  directoryRun,
  directoryStop,
  matchesProject,
  mergeDirectory,
  type Directory,
  type ProjectFilter,
} from './projectDirectory'
import { useProjectListEvents } from './useProjectListEvents'
import { copyProjectPlan } from './projectCopy'
import { NodePolicy } from './NodePolicy'
import { reserveMember } from '@/kcoder/gateway/runtime/teamWorkspaceMembers'
import { TaskDependencyGraph } from './TaskDependencyGraph'
import { actionClass, fieldClass, Notice } from './TeamUi'
import { ProjectNetworkIcon } from './TeamIcons'
import { CoordinationSession, DraftCoordination } from './ProjectCoordination'
import { useCoordination } from './useCoordination'
import type { OpenExecution } from './ProjectExecution'

interface Props {
  serverId: string
  paths: string[]
  choices: TaskWorkspaceThreadChoice[]
  initialPath?: string
  refresh: number
  visible: boolean
  open: (source: TaskWorkspaceThreadChoice) => void
  onCreated: () => void
  onOpenExecution?: OpenExecution
}
const blank = (): ProjectTask => ({ id: createRandomUuid(), title: '', dependsOn: [] })
const validLabel = (s: string) =>
  s.trim().length > 0 && new TextEncoder().encode(s.trim()).length <= 512 && !/\p{Cc}/u.test(s)

function ProjectForm({
  id,
  copy,
  priority,
  onSave,
  onClose,
  busy,
  error,
}: {
  id: string
  copy?: ProjectPlan
  priority: boolean
  onSave: (plan: ProjectPlan, recover: boolean) => void
  onClose: () => void
  busy: boolean
  error: boolean
}) {
  const { t } = useTranslation('taskWorkspace')
  const session = useCoordination()
  const [plan, setPlan] = useState<ProjectPlan>(
    () =>
      copy ?? {
        id,
        title: '',
        tasks: [blank(), blank()],
      }
  )
  const [confirmed, setConfirmed] = useState<ProjectPlan>()
  const [warning, setWarning] = useState(false)
  const [blocked, setBlocked] = useState('')
  const [previousEdges, setPreviousEdges] = useState<Map<string, string[]>>()
  const edges = plan.tasks.reduce((count, row) => count + row.dependsOn.length, 0)
  const serial = plan.tasks.map((row, index) => {
    const prior = plan.tasks[index - 1]
    return !prior || row.dependsOn.includes(prior.id)
      ? row
      : { ...row, dependsOn: [...row.dependsOn, prior.id] }
  })
  const canSequence =
    serial.some((row, i) => row !== plan.tasks[i]) &&
    serial.reduce((n, row) => n + row.dependsOn.length, 0) <= 128
  const revise = (id: string, patch: Partial<ProjectTask>) => {
    setBlocked('')
    if (patch.dependsOn) setPreviousEdges(undefined)
    setPlan(p => ({
      ...p,
      tasks: p.tasks.map(row => (row.id === id ? { ...row, ...patch } : row)),
    }))
  }
  const remove = (id: string) => {
    const affected = plan.tasks.filter(n => n.dependsOn.includes(id))
    if (affected.length) {
      const name = (n: ProjectTask) =>
        n.title || t('team.nodeNumber', { index: plan.tasks.indexOf(n) + 1 })
      setBlocked(
        t('team.changes.rewire', {
          name: name(plan.tasks.find(n => n.id === id)!),
          names: affected.map(name).join(', '),
        })
      )
      return
    }
    setPreviousEdges(undefined)
    setBlocked('')
    setPlan(p => ({ ...p, tasks: p.tasks.filter(row => row.id !== id) }))
  }
  const submit = () => {
    if (confirmed) {
      onSave(confirmed, true)
      return
    }
    if (!validLabel(plan.title) || plan.tasks.some(n => !validLabel(n.title)) || edges > 128) {
      setWarning(true)
      return
    }
    const next = {
      ...plan,
      title: plan.title.trim(),
      tasks: plan.tasks.map(row => ({ ...row, title: row.title.trim() })),
    }
    setConfirmed(next)
    onSave(next, false)
  }
  return (
    <form
      data-testid="team-create-project"
      className="min-w-0 space-y-5"
      onSubmit={e => {
        e.preventDefault()
        if (!busy) submit()
      }}
    >
      <div className="flex items-center gap-3">
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          type="button"
          aria-label={t('team.list')}
          onClick={onClose}
        >
          <ArrowLeft className="size-4" />
        </Button>
        <h2 className="text-lg font-semibold">{t(copy ? 'team.duplicate' : 'team.new')}</h2>
      </div>
      {copy && <Notice>{t('team.copyScope')}</Notice>}
      <fieldset className="min-w-0 space-y-4" disabled={busy || !!confirmed}>
        <label className="block space-y-1.5 text-sm font-medium">
          {t('team.project')}
          <input
            autoFocus
            required
            className={fieldClass}
            value={plan.title}
            maxLength={512}
            placeholder={t('team.projectExample')}
            aria-invalid={warning && !validLabel(plan.title)}
            onChange={e => setPlan({ ...plan, title: e.target.value })}
          />
        </label>
        <DraftCoordination
          session={session}
          title={plan.title}
          nodes={plan.tasks.map(row => ({
            ...reserveMember(row.id, row.title, row.dependsOn),
            priority: row.priority,
          }))}
          label={node => node.title ?? ''}
          change={nodes => {
            setBlocked('')
            setWarning(false)
            setPreviousEdges(undefined)
            setPlan({
              ...plan,
              tasks: nodes.map(n => ({
                id: n.nodeId,
                title: n.title ?? '',
                dependsOn: n.dependsOn,
                ...(n.priority && { priority: n.priority }),
              })),
            })
          }}
          disabled={busy || !!confirmed}
          valid={validLabel(plan.title) && plan.tasks.every(n => validLabel(n.title))}
          canSplit={
            validLabel(plan.title) &&
            plan.tasks.length <= 3 &&
            plan.tasks.every(n => !n.title.trim() && !n.dependsOn.length && !n.priority)
          }
          allowPriority={priority}
        />
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-semibold">
            {t('team.nodes')}{' '}
            <span className="text-xs font-normal text-text-secondary">
              {plan.tasks.length} / 32
            </span>
          </h3>
          <div className="flex flex-wrap justify-end gap-2">
            {(previousEdges || canSequence) && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setBlocked('')
                  if (previousEdges) {
                    setPlan({
                      ...plan,
                      tasks: plan.tasks.map(n => ({
                        ...n,
                        dependsOn: previousEdges.get(n.id) ?? n.dependsOn,
                      })),
                    })
                    setPreviousEdges(undefined)
                  } else {
                    setPreviousEdges(new Map(plan.tasks.map(n => [n.id, n.dependsOn])))
                    setPlan({ ...plan, tasks: serial })
                  }
                }}
              >
                {t(previousEdges ? 'team.planner.undo' : 'team.planner.serial')}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={plan.tasks.length >= 32}
              onClick={() => {
                setPreviousEdges(undefined)
                setPlan({ ...plan, tasks: [...plan.tasks, blank()] })
              }}
            >
              <Plus className="size-4" />
              {t('team.add')}
            </Button>
          </div>
        </div>
        {blocked && (
          <p role="alert" className="text-sm text-destructive">
            {blocked}
          </p>
        )}
        {previousEdges && (
          <p className="text-xs text-text-secondary">{t('team.planner.serialHint')}</p>
        )}
        <div className="divide-y divide-border rounded-xl border border-border">
          {plan.tasks.map((row, index) => (
            <div key={row.id} className="min-w-0 space-y-2 p-3">
              <div className="flex items-center gap-2">
                <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs tabular-nums">
                  {index + 1}
                </span>
                <input
                  className={fieldClass + ' min-w-0 flex-1'}
                  required
                  value={row.title}
                  maxLength={512}
                  aria-label={t('team.nodeNumber', { index: index + 1 })}
                  placeholder={t('team.requirementPlaceholder')}
                  aria-invalid={warning && !validLabel(row.title)}
                  onChange={e => revise(row.id, { title: e.target.value })}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="shrink-0"
                  disabled={plan.tasks.length === 1}
                  aria-label={t('team.remove', { name: row.title || String(index + 1) })}
                  onClick={() => remove(row.id)}
                >
                  <Trash2 className="size-4" />
                </Button>
              </div>
              {priority && (
                <div className="pl-8">
                  <NodePolicy
                    node={{ ...reserveMember(row.id, row.title), priority: row.priority }}
                    native
                    title={row.title || t('team.nodeNumber', { index: index + 1 })}
                    change={next => revise(row.id, { priority: next.priority })}
                  />
                </div>
              )}
              {index > 0 && (
                <div
                  role="group"
                  aria-label={
                    t('team.nodeNumber', { index: index + 1 }) + ' · ' + t('team.depends')
                  }
                  className="flex min-w-0 flex-wrap items-center gap-2 pl-8 text-xs text-text-secondary"
                >
                  <span>{t('team.depends')}</span>
                  {plan.tasks.slice(0, index).map((prior, i) => {
                    const checked = row.dependsOn.includes(prior.id)
                    return (
                      <Button
                        key={prior.id}
                        type="button"
                        title={prior.title}
                        className="h-auto min-h-8 max-w-44 px-2 text-xs aria-pressed:border-focus aria-pressed:bg-focus/10 aria-pressed:text-focus"
                        variant={checked ? 'secondary' : 'outline'}
                        aria-pressed={checked}
                        onClick={() =>
                          revise(row.id, {
                            dependsOn: checked
                              ? row.dependsOn.filter(v => v !== prior.id)
                              : [...row.dependsOn, prior.id],
                          })
                        }
                      >
                        {checked && <Check className="size-3.5 shrink-0" aria-hidden />}
                        <span className="truncate">
                          {i + 1} {prior.title}
                        </span>
                      </Button>
                    )
                  })}
                </div>
              )}
            </div>
          ))}
        </div>
        <TaskDependencyGraph
          nodes={plan.tasks.map(n => ({ nodeId: n.id, title: n.title, dependsOn: n.dependsOn }))}
          priorOnly
          onChange={(id, parents) => revise(id, { dependsOn: parents })}
        />
      </fieldset>
      <p className="text-sm text-text-secondary">{t('team.planDescription')}</p>
      {warning && (
        <p role="alert" className="text-sm text-destructive">
          {t('team.checkFields')}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {t('team.setupFailed')}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
          {t('team.cancel')}
        </Button>
        <Button type="submit" disabled={busy}>
          <StableLabel alternatives={[t('team.saveProject'), t('team.savingProject')]}>
            {t(busy ? 'team.savingProject' : confirmed ? 'team.resumeSetup' : 'team.saveProject')}
          </StableLabel>
        </Button>
      </div>
    </form>
  )
}

export function TeamProjects(props: Props) {
  const [revision, setRevision] = useState(0)
  useEffect(
    () =>
      listenAccountContextChanges(target => {
        if (target === props.serverId) setRevision(current => current + 1)
      }),
    [props.serverId]
  )
  return <ProjectDirectory key={JSON.stringify([props.serverId, revision])} {...props} />
}

function ProjectDirectory({
  serverId,
  paths,
  choices,
  initialPath,
  refresh,
  visible,
  open,
  onCreated,
  onOpenExecution,
}: Props) {
  const { t } = useTranslation('taskWorkspace')
  const [workspace, setWorkspace] = useState(initialPath || paths[0] || '')
  const [list, setList] = useState<Directory>()
  const [operation, setOperation] = useState<'read' | 'more' | 'write'>()
  const busy = operation !== undefined
  const [failed, setFailed] = useState(false)
  const [rev, setRev] = useState(0)
  const [editing, setEditing] = useState<string>()
  const [copy, setCopy] = useState<ProjectPlan>()
  const [view, setView] = useState<ProjectFilter>('current')
  const [archiveIssue, setArchiveIssue] = useState<'unknown' | 'pending'>()
  const [archiveNotice, setArchiveNotice] = useState<string>()
  const filter = useRef<HTMLButtonElement>(null)
  const [moreFailed, setMoreFailed] = useState(false)
  const [selected, setSelected] = useState<OpenProject>()
  const live = useRef(false)
  const pageLifetime = useRef<AbortSignal>(undefined)
  const writing = useRef(false)
  const [account] = useState(() => captureAccountContextRevision())
  const current = () => live.current && account(serverId)
  const shownWorkspace = workspace || list?.workspacePath || ''
  const workspaceChoices =
    shownWorkspace && !paths.some(path => sameWorkspacePath(path, shownWorkspace))
      ? [shownWorkspace, ...paths]
      : paths
  useProjectListEvents(visible && !editing && !selected && !busy, serverId, list, setList)
  const observedStops = useRef(new WeakMap<ProjectRow, ReturnType<typeof directoryStop>>())
  useEffect(() => {
    if (!visible || editing || selected || !list?.canOverview || !account(serverId)) return
    // Reconcile receipts even for filtered-out projects. Unchanged rows do
    // not need another session-storage lookup when a sibling progresses.
    const subscriptions: (() => void)[] = []
    for (const row of list.projects) {
      const run = directoryRun(row, serverId, list.workspacePath)
      if (!run) continue
      const observed = observedStops.current.get(row)
      const stop = observed ?? directoryStop(row, run)
      let waiting = stop.pending()
      subscriptions.push(
        stop.subscribe(() => {
          const pending = stop.pending()
          if (waiting && !pending && live.current && account(serverId) && !writing.current)
            setRev(value => value + 1)
          waiting = pending
        })
      )
      if (!observed) {
        observedStops.current.set(row, stop)
        stop.observeSummary(run)
      }
    }
    return () => subscriptions.forEach(unsubscribe => unsubscribe())
  }, [account, editing, list, selected, serverId, visible])
  useEffect(() => {
    live.current = visible
    return () => {
      live.current = false
    }
  }, [visible])
  useEffect(() => {
    if (!visible || editing || selected) return
    const abort = new AbortController()
    pageLifetime.current = abort.signal
    if (writing.current) return () => abort.abort()
    setOperation('read')
    setFailed(false)
    setMoreFailed(false)
    void requestLocalExecutor<ProjectList>(
      'runtime.teamProjects',
      { action: 'list', deviceId: serverId, workspacePath: workspace || undefined },
      { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(20000)]) }
    )
      .then(result => {
        if (abort.signal.aborted || !account(serverId)) return
        if (workspace && !sameWorkspacePath(result.workspacePath, workspace))
          throw Error('TEAM_OWNER_CHANGED')
        setList(previous => mergeDirectory(previous, result))
        if (!result.incomplete && !result.projects.some(row => row.archiveUnknown)) {
          setArchiveIssue(undefined)
        }
        setView(previous => {
          if (previous === 'archived')
            return result.canArchive || result.projects.some(row => row.archived)
              ? previous
              : 'current'
          return result.canOverview ? previous : 'current'
        })
      })
      .catch(error => {
        if (abort.signal.aborted || !account(serverId)) return
        const retired =
          error?.name === 'AbortError' ||
          ['TEAM_OWNER_CHANGED', 'TEAM_TARGET_INVALID'].includes(error?.message)
        setList(previous =>
          retired || !previous?.projects.length
            ? undefined
            : {
                ...previous,
                incomplete: true,
                projects: previous.projects.map(row => ({ ...row, retained: true })),
              }
        )
        setFailed(true)
      })
      .finally(() => {
        if (!abort.signal.aborted) setOperation(undefined)
      })
    return () => abort.abort()
  }, [serverId, workspace, refresh, rev, editing, selected, visible, account])
  const more = async () => {
    const lifetime = pageLifetime.current
    if (!lifetime || lifetime.aborted || !list?.nextCursor || !current() || busy || writing.current)
      return
    setOperation('more')
    setMoreFailed(false)
    try {
      const next = await requestLocalExecutor<ProjectList>(
        'runtime.teamProjects',
        {
          action: 'list',
          deviceId: serverId,
          workspacePath: list.workspacePath,
          cursor: list.nextCursor,
        },
        { signal: AbortSignal.any([lifetime, AbortSignal.timeout(20000)]) }
      )
      if (
        lifetime.aborted ||
        !current() ||
        !next.supported ||
        !sameWorkspacePath(next.workspacePath, list.workspacePath)
      )
        throw Error('TEAM_OWNER_CHANGED')
      setList(prev => (prev === list ? mergeDirectory(prev, next, true) : prev))
    } catch {
      if (!lifetime.aborted && current()) setMoreFailed(true)
    } finally {
      if (!lifetime.aborted) setOperation(undefined)
    }
  }
  const back = () => {
    setCopy(undefined)
    setEditing(undefined)
    setSelected(undefined)
    setFailed(false)
  }
  const changeArchive = async (project: ProjectRow) => {
    if (
      !current() ||
      busy ||
      writing.current ||
      archiveIssue === 'unknown' ||
      !list?.canArchive ||
      !list.projects.includes(project) ||
      !project.workId.startsWith('team-project-')
    )
      return
    writing.current = true
    setOperation('write')
    setArchiveNotice(undefined)
    setArchiveIssue(undefined)
    const action = project.archived ? 'restore' : 'archive'
    try {
      const result = await requestLocalExecutor<ProjectArchiveReply>(
        'runtime.teamProjects',
        {
          action,
          deviceId: serverId,
          workspacePath: list.workspacePath,
          threadId: project.threadId,
          workId: project.workId,
          requestId: createRandomUuid(),
          confirmed: true,
        },
        { signal: AbortSignal.timeout(30000) }
      )
      if (!current()) return
      if ('assignmentPending' in result && action === 'archive' && result.assignmentPending) {
        setArchiveIssue('pending')
        return
      }
      if (!('archived' in result)) throw Error('TEAM_ARCHIVE_UNKNOWN')
      if (result.archived !== (action === 'archive')) throw Error('TEAM_ARCHIVE_UNKNOWN')
      setList(previous =>
        previous === list
          ? {
              ...list,
              projects: list.projects.map(row =>
                row === project ? { ...row, archived: result.archived } : row
              ),
            }
          : previous
      )
      setArchiveNotice(
        t(result.archived ? 'team.directory.moved' : 'team.directory.restored', {
          name: project.title,
        })
      )
      requestAnimationFrame(() => filter.current?.focus({ preventScroll: true }))
    } catch {
      if (current()) setArchiveIssue('unknown')
    } finally {
      writing.current = false
      setOperation(undefined)
    }
  }
  const enter = async (
    input:
      | { action: 'create'; plan: ProjectPlan; recover: boolean }
      | { action: 'open'; source: ProjectRow }
  ) => {
    if (!current() || writing.current || !list || busy) return
    writing.current = true
    setOperation('write')
    setFailed(false)
    setArchiveNotice(undefined)
    try {
      const value = await requestLocalExecutor<OpenProject>(
        'runtime.teamProjects',
        {
          deviceId: serverId,
          workspacePath: list.workspacePath,
          ...(input.action === 'create'
            ? input
            : {
                action: 'open',
                threadId: input.source.threadId,
                workId: input.source.workId,
                title: input.source.title,
              }),
        },
        { signal: AbortSignal.timeout(120000) }
      )
      if (
        !current() ||
        value.root.deviceId !== serverId ||
        !sameWorkspacePath(value.root.workspacePath, list.workspacePath) ||
        (input.action === 'open' &&
          (value.root.workId !== input.source.workId ||
            value.root.threadId !== input.source.threadId))
      )
        throw Error('TEAM_OWNER_CHANGED')
      setCopy(undefined)
      if (input.action === 'create') setView('current')
      setSelected(value)
      setEditing(undefined)
      if (input.action === 'create') onCreated()
    } catch {
      if (current()) setFailed(true)
    } finally {
      writing.current = false
      setOperation(undefined)
    }
  }
  const rows = choices.filter(
    c =>
      c.workspacePath &&
      list &&
      sameWorkspacePath(c.workspacePath, list.workspacePath) &&
      c.workId &&
      !c.board?.stale &&
      !c.board?.workScanIncomplete &&
      !c.workId.startsWith('team-node-') &&
      !c.workId.startsWith('team-project-')
  )
  const sources = rows.filter(c => !list?.projects.some(r => r.workId === c.workId))
  const resume = (row: ProjectRow) => void enter({ action: 'open', source: row })
  const projects = list?.projects.filter(row => matchesProject(row, view)) ?? []
  const filters: ProjectFilter[] = ['current']
  if (list?.canOverview) filters.push('running', 'attention')
  if (list?.canArchive || list?.projects.some(row => row.archived)) filters.push('archived')
  const statusFilter = view === 'running' || view === 'attention'
  const unconfirmed = list?.projects.some(
    row =>
      row.archiveUnknown ||
      row.retained ||
      (statusFilter && !row.archived && (!row.overview || row.progressStale))
  )
  const empty = {
    current: 'team.directory.noCurrent',
    archived: 'team.directory.noArchived',
    running: 'team.projectList.noRunning',
    attention: 'team.projectList.noAttention',
  }
  const directory = (
    <div className="studio-page-gutter min-h-full min-w-0 py-6">
      <PageContent
        key={editing ? 'form' : (selected?.root.workId ?? 'list')}
        className="space-y-5"
        data-testid="team-projects"
        aria-busy={busy}
      >
        {selected && !editing ? (
          <>
            <Button variant="ghost" size="sm" data-testid="team-projects-back" onClick={back}>
              <ArrowLeft className="size-4" />
              {t('team.list')}
            </Button>
            {selected.root.archived && <Notice>{t('team.directory.readOnly')}</Notice>}
            <TeamProjectPanel
              key={selected.root.workId}
              selected={selected.root}
              choices={choices}
              owner={JSON.stringify(selected.root)}
              serverId={serverId}
              isCurrent={current}
              open={open}
              initialGraph={selected.graph}
              onOpenExecution={onOpenExecution}
              initialGraphs={selected.graphs}
              archived={selected.root.archived}
              copyProject={
                selected.canCopy &&
                list?.canReserve &&
                selected.root.workId.startsWith('team-project-')
                  ? graph => {
                      if (!current() || writing.current) return
                      const plan = copyProjectPlan(graph, title => t('team.copyTitle', { title }))
                      if (!plan) return
                      setCopy(plan)
                      setFailed(false)
                      setEditing(plan.id)
                    }
                  : undefined
              }
            />
          </>
        ) : editing ? (
          <ProjectForm
            id={editing}
            copy={copy}
            priority={!!list?.canSetPriority}
            busy={busy}
            error={failed}
            onClose={back}
            onSave={(plan, recover) => void enter({ action: 'create', plan, recover })}
          />
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="min-w-0 text-lg font-semibold">{t('team.list')}</h2>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {workspaceChoices.length > 1 && (
                  <SettingsSelect
                    density="compact"
                    value={
                      workspaceChoices.find(path => sameWorkspacePath(path, shownWorkspace)) ||
                      shownWorkspace
                    }
                    aria-label={t('team.workspaceChoice')}
                    disabled={operation === 'write'}
                    onChange={e => {
                      setWorkspace(e.target.value)
                      setList(undefined)
                      setFailed(false)
                      setView('current')
                      setArchiveIssue(undefined)
                      setArchiveNotice(undefined)
                    }}
                  >
                    {workspaceChoices.map(path => (
                      <option key={path} value={path}>
                        {path}
                      </option>
                    ))}
                  </SettingsSelect>
                )}
                <Button
                  size="sm"
                  disabled={!list?.supported || list.canReserve === false || failed || busy}
                  onClick={() => setEditing(createRandomUuid())}
                >
                  <Plus className="size-4" />
                  {t('team.new')}
                </Button>
              </div>
            </div>
            {(failed && !list) || (list && !list.supported) ? (
              <div className="space-y-3 rounded-xl border border-border p-4" role="status">
                <p>{t(failed ? 'team.unavailable' : 'team.updateHost')}</p>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => setRev(r => r + 1)}
                >
                  <RefreshCw className="size-4" />
                  {t('team.refresh')}
                </Button>
              </div>
            ) : !list ? (
              <p role="status" className="text-sm text-text-secondary">
                {t('team.loadingProjects')}
              </p>
            ) : (
              <>
                {list.canReserve === false && <p role="status">{t('team.updateHost')}</p>}
                <div
                  role="group"
                  aria-label={t('team.directory.filter')}
                  className="flex min-w-0 flex-wrap items-center gap-1"
                >
                  {filters.map(value => (
                    <Button
                      key={value}
                      ref={value === view ? filter : undefined}
                      data-testid={'team-show-' + value}
                      size="sm"
                      className={actionClass}
                      variant={value === view ? 'secondary' : 'ghost'}
                      disabled={operation === 'write'}
                      aria-pressed={value === view}
                      onClick={() => {
                        setView(value)
                        setArchiveNotice(undefined)
                      }}
                    >
                      {t('team.projectList.' + value)}
                    </Button>
                  ))}
                  <Button
                    size="sm"
                    data-testid="team-refresh-projects"
                    className={actionClass + ' ml-auto'}
                    variant="ghost"
                    disabled={operation === 'write' || operation === 'more'}
                    pending={operation === 'read'}
                    pendingLabel={t('team.loadingProjects')}
                    onClick={() => setRev(r => r + 1)}
                  >
                    <RefreshCw aria-hidden />
                    {t('team.refresh')}
                  </Button>
                </div>
                {failed ? (
                  <Notice alert>
                    {t(list.incomplete ? 'team.projectList.unavailable' : 'team.unavailable')}
                  </Notice>
                ) : list.incomplete ? (
                  <Notice>{t('team.projectList.partial')}</Notice>
                ) : unconfirmed && (view !== 'current' || !projects.length) ? (
                  <Notice>{t('team.projectList.partialFilter')}</Notice>
                ) : null}
                {list.canOverview === false && list.projects.length > 0 && (
                  <Notice>{t('team.projectList.unsupported')}</Notice>
                )}
                {archiveIssue && (
                  <Notice alert>
                    {t(
                      archiveIssue === 'pending'
                        ? 'team.projectList.assignmentPending'
                        : 'team.directory.unknown'
                    )}
                  </Notice>
                )}
                {archiveNotice && <Notice>{archiveNotice}</Notice>}
                {projects.length ? (
                  <ul className="divide-y divide-border rounded-xl border border-border">
                    {projects.map(item => (
                      <ProjectListItem
                        key={item.threadId + ':' + item.workId}
                        project={item}
                        busy={busy}
                        open={() => resume(item)}
                        run={
                          visible && list.canOverview
                            ? directoryRun(item, serverId, list.workspacePath)
                            : undefined
                        }
                        current={current}
                        changeArchive={
                          list.canArchive &&
                          archiveIssue !== 'unknown' &&
                          !item.archiveUnknown &&
                          !item.retained
                            ? () => void changeArchive(item)
                            : undefined
                        }
                      />
                    ))}
                  </ul>
                ) : list.nextCursor || list.incomplete || unconfirmed ? null : view !== 'current' ||
                  list.projects.length ? (
                  <p role="status" className="text-sm text-text-secondary">
                    {t(empty[view])}
                  </p>
                ) : (
                  <section className="flex min-h-64 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border px-6 text-center">
                    <ProjectNetworkIcon className="size-8 text-text-secondary" aria-hidden />
                    <h3 className="text-base font-medium">{t('team.firstProject')}</h3>
                    <p className="max-w-md text-sm text-text-secondary">{t('team.firstHint')}</p>
                  </section>
                )}
                {moreFailed && <p role="alert">{t('team.unavailable')}</p>}
                {list.nextCursor && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void more()}
                    disabled={busy && operation !== 'more'}
                    pending={operation === 'more'}
                    pendingLabel={t('team.loadingProjects')}
                    className={actionClass}
                  >
                    {t('team.moreProjects')}
                  </Button>
                )}
                {view === 'current' && sources.length > 0 && (
                  <details className="text-sm text-text-secondary">
                    <summary className="cursor-pointer py-2">{t('team.fromExisting')}</summary>
                    {sources.map(c => (
                      <Button
                        key={c.threadId + '-' + c.workId}
                        variant="ghost"
                        className="w-full justify-start text-left"
                        disabled={busy}
                        onClick={() =>
                          resume({
                            deviceId: serverId,
                            threadId: c.threadId,
                            workId: c.workId!,
                            workspacePath: c.workspacePath!,
                            title: c.title,
                          })
                        }
                      >
                        <span className="truncate">{c.title}</span>
                      </Button>
                    ))}
                  </details>
                )}
              </>
            )}
          </>
        )}
      </PageContent>
    </div>
  )
  const session = editing ? 'team-project-' + editing : selected?.root.workId
  return <CoordinationSession key={session}>{directory}</CoordinationSession>
}
