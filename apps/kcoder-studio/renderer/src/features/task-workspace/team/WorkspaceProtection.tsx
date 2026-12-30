import { useEffect, useRef, useState } from 'react'
import { FolderLock, GitBranch, GitCompareArrows, Folder } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import { requestLocalExecutor } from '@/host/localExecutor'
import { createRandomUuid } from '@/lib/random-id'
import {
  captureAccountContextRevision,
  listenAccountContextChanges,
} from '@/kcoder/accountContextEvents'
import type { TeamGraph, TeamRoot } from '@/kcoder/gateway/runtime/teamWork'
import {
  validWorkspaceLayout,
  workspaceCommit,
  workspaceDirectory,
} from '@/kcoder/gateway/runtime/teamHostedExecution'
import {
  isTeamWorkspaceChanges,
  isTeamWorkspacePreview,
} from '../../../../../shared/generated/contractGuards.mjs'
import type { ProjectTurn } from '@/kcoder/gateway/runtime/teamProjectExecution'
import type {
  TeamWorkspaceChanges,
  TeamWorkspacePreview,
} from '../../../../../shared/generated/contracts'
import { actionClass, fieldClass, Notice } from './TeamUi'
import { unprotected, type Choice, type Protection } from './workspaceLayout'

interface Common {
  root: TeamRoot
  graph: TeamGraph
}
const address = ({ root, graph }: Common) => ({
  deviceId: root.deviceId,
  workspacePath: root.workspacePath,
  threadId: root.threadId,
  workId: root.workId,
  graphId: graph.graphId,
  graphRevision: graph.graphRevision,
})

export function WorkspacePolicy({
  root,
  graph,
  value,
  change,
  commands,
  locked,
}: Common & {
  locked?: Set<string>
  value: Protection
  change: (draft: Protection) => void
  commands: Set<string>
}) {
  const { t } = useTranslation('taskWorkspace')
  const [error, setError] = useState(false)
  const controller = useRef<AbortController | undefined>(undefined)
  const scope = JSON.stringify(address({ root, graph }))
  const previous = useRef(scope)
  useEffect(() => {
    const reset = () => {
      controller.current?.abort()
      setError(false)
      change(unprotected())
    }
    if (previous.current !== scope) reset()
    previous.current = scope
    const stop = listenAccountContextChanges(reset)
    return () => {
      controller.current?.abort()
      stop()
    }
  }, [change, scope])
  const choose = async (mode: Choice) => {
    controller.current?.abort()
    const ctrl = new AbortController()
    controller.current = ctrl
    const next = { ...value, mode, preview: undefined }
    setError(false)
    change(next)
    if (mode !== 'worktree') return
    const account = captureAccountContextRevision()
    try {
      const preview = await requestLocalExecutor<TeamWorkspacePreview>(
        'runtime.teamProjects',
        {
          ...address({ root, graph }),
          action: 'workspacePreview',
        },
        { signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(20000)]) }
      )
      if (
        !isTeamWorkspacePreview(preview) ||
        preview.graphId !== graph.graphId ||
        preview.graphRevision !== graph.graphRevision ||
        (preview.git && !workspaceCommit(preview.baseCommit))
      )
        throw Error('TEAM_PROJECT_CHANGED')
      if (!ctrl.signal.aborted && account(root.deviceId)) change({ ...next, preview })
    } catch {
      if (!ctrl.signal.aborted && account(root.deviceId)) setError(true)
    }
  }
  return (
    <fieldset className="space-y-2 border-y border-border py-3" data-testid="team-workspace-policy">
      <legend className="pr-2 text-sm font-medium">{t('team.protection.title')}</legend>
      {locked ? (
        <p className="text-sm text-text-secondary">{t('team.protection.resume')}</p>
      ) : (
        <div className="flex flex-wrap gap-1">
          {(
            [
              ['shared', Folder],
              ['protected', FolderLock],
              ['worktree', GitBranch],
            ] as const
          ).map(([mode, Icon]) => (
            <Button
              key={mode}
              type="button"
              data-testid={'team-mode-' + mode}
              size="sm"
              className={actionClass}
              aria-pressed={value.mode === mode}
              variant={value.mode === mode ? 'default' : 'outline'}
              onClick={() => void choose(mode)}
            >
              <Icon aria-hidden />
              {t('team.protection.' + mode)}
            </Button>
          ))}
        </div>
      )}
      {!locked && (
        <p className="text-sm text-text-secondary">{t('team.protection.' + value.mode + 'Hint')}</p>
      )}
      {!locked &&
        value.mode === 'worktree' &&
        (!value.preview ? (
          <Notice alert={error}>
            {t(error ? 'team.protection.error' : 'team.protection.checking')}
          </Notice>
        ) : value.preview.pathTooLong ? (
          <Notice alert>{t('team.protection.pathTooLong')}</Notice>
        ) : !value.preview.git || value.preview.dirty ? (
          <Notice alert>
            {t(value.preview.git ? 'team.protection.dirty' : 'team.protection.noGit')}
          </Notice>
        ) : (
          <p className="text-xs text-text-secondary">
            {t('team.protection.base')} <code>{value.preview.baseCommit?.slice(0, 12)}</code>
          </p>
        ))}
      {value.mode !== 'shared' &&
        (locked ||
          value.mode === 'protected' ||
          (value.preview?.git && !value.preview.dirty && !value.preview.pathTooLong)) &&
        graph.nodes.map(({ nodeId: id, title }, i) => {
          if (locked?.has(id)) return null
          const read = !!value.readOnly[id]
          const path = value.paths[id] ?? ''
          const bad =
            value.mode === 'protected' &&
            !!path.trim() &&
            !workspaceDirectory(path.trim().replaceAll('\\', '/'))
          return (
            <div key={id} className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate" title={title ?? id}>
                {i + 1} · {title}
              </span>
              {value.mode === 'protected' && (
                <input
                  className={fieldClass + ' max-w-56'}
                  value={path}
                  aria-invalid={bad}
                  aria-label={t('team.protection.directoryFor', { name: title })}
                  placeholder={t('team.protection.directory')}
                  onChange={e =>
                    change({ ...value, paths: { ...value.paths, [id]: e.currentTarget.value } })
                  }
                />
              )}
              <label className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={read}
                  aria-label={t('team.protection.readOnlyFor', { name: title })}
                  onChange={e =>
                    change({
                      ...value,
                      readOnly: { ...value.readOnly, [id]: e.currentTarget.checked },
                    })
                  }
                />
                {t('team.protection.readOnly')}
              </label>
              {(bad || (read && commands.has(id))) && (
                <p role="alert" className="basis-full text-xs text-destructive">
                  {t(bad ? 'team.protection.badPath' : 'team.protection.readOnlyCommand')}
                </p>
              )}
            </div>
          )
        })}
    </fieldset>
  )
}

type QueueProps = Common & { result: ProjectTurn; active: boolean }
const reviewable = new Set(['completed', 'stopped', 'blocked'])
const outcomes = new Set([
  'empty',
  'ready',
  'stale',
  'conflict',
  'blocked',
  'applied',
  'unconfirmed',
  'viewer',
  'previous',
  'matches',
  'unchanged',
  'closed',
])

export function WorkspaceQueue(props: QueueProps) {
  const { result, graph, active } = props
  if (
    !result.hosted ||
    !result.layoutSupported ||
    !result.runId ||
    !validWorkspaceLayout(result.layout, graph)
  )
    return null
  // Never carry an open confirmation into another run, owner or turn.
  const key = JSON.stringify([
    address(props),
    result.runId,
    result.layout,
    result.state,
    active,
    result.members.map(m => [m.nodeId, m.turnId, m.address?.threadId, m.state]),
  ])
  return <WorkspaceReview key={key} {...props} />
}

function WorkspaceReview({ root, graph, result, active }: QueueProps) {
  const { t } = useTranslation('taskWorkspace')
  const [changes, setChanges] = useState<TeamWorkspaceChanges>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const current = useRef<AbortController | undefined>(undefined)
  useEffect(() => {
    const stop = listenAccountContextChanges(() => {
      current.current?.abort()
      current.current = undefined
      setBusy(false)
      setChanges(undefined)
      setConfirm(false)
      setError(false)
    })
    return () => {
      current.current?.abort()
      stop()
    }
  }, [])
  const reconciliation =
    !!changes && ['matches', 'unchanged', 'unconfirmed'].includes(changes.state)
  const inspect = async (nodeId: string, apply = false) => {
    if (
      !result.runId ||
      !reviewable.has(result.state) ||
      result.layout?.mode !== 'worktree' ||
      !result.members.some(m => m.nodeId === nodeId && !!m.turnId) ||
      !active ||
      busy ||
      current.current ||
      (apply &&
        (!confirm || (!reconciliation && changes?.state !== 'ready') || changes?.nodeId !== nodeId))
    )
      return
    const ctrl = new AbortController()
    current.current = ctrl
    const account = captureAccountContextRevision()
    setError(false)
    setBusy(true)
    setConfirm(false)
    try {
      const reply = await requestLocalExecutor<TeamWorkspaceChanges>(
        'runtime.teamProjects',
        {
          ...address({ root, graph }),
          runId: result.runId,
          nodeId,
          action: apply
            ? reconciliation
              ? 'workspaceReconcile'
              : 'workspaceApply'
            : 'workspaceDiff',
          ...(apply && { digest: changes?.digest, requestId: createRandomUuid(), confirmed: true }),
        },
        { signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(90000)]) }
      )
      if (
        !isTeamWorkspaceChanges(reply) ||
        reply.graphId !== graph.graphId ||
        reply.graphRevision !== graph.graphRevision ||
        reply.runId !== result.runId ||
        reply.nodeId !== nodeId ||
        reply.baseCommit !== result.layout.baseCommit ||
        !/^[a-f0-9]{64}$/.test(reply.digest) ||
        !outcomes.has(reply.state) ||
        (reply.state === 'applied' ? !reply.appliedBy?.trim() : reply.appliedBy != null) ||
        (!workspaceCommit(reply.head) &&
          !(
            reply.head === '' &&
            !reply.patch &&
            !reply.files.length &&
            ['unconfirmed', 'closed', 'previous', 'viewer'].includes(reply.state)
          )) ||
        (reply.state === 'ready' &&
          (result.layout.members.some(m => m.nodeId === nodeId && m.readOnly) ||
            !result.members.some(m => m.nodeId === nodeId && m.state === 'completed'))) ||
        (apply &&
          (reply.digest !== changes?.digest ||
            reply.state !== (reconciliation ? 'closed' : 'applied')))
      )
        throw Error('TEAM_RECEIPT_INVALID')
      if (!ctrl.signal.aborted && account(root.deviceId)) setChanges(reply)
    } catch {
      if (!ctrl.signal.aborted && account(root.deviceId)) {
        setChanges(undefined)
        setError(true)
      }
    } finally {
      if (current.current === ctrl) {
        if (!ctrl.signal.aborted) setBusy(false)
        current.current = undefined
      }
    }
  }
  const layout = result.layout
  if (!layout) return null
  return (
    <div className="space-y-2 border-t border-border pt-3 text-sm">
      <div className="font-medium">
        {t('team.protection.' + layout.mode)}{' '}
        {layout.baseCommit && <code>{layout.baseCommit.slice(0, 12)}</code>}
      </div>
      {layout.mode === 'protected' ? (
        <ol className="space-y-1 text-text-secondary">
          {layout.members.map(m => (
            <li key={m.nodeId} className="break-words">
              {graph.nodes.find(n => n.nodeId === m.nodeId)?.title} ·{' '}
              {m.directory || t('team.protection.root')}{' '}
              {m.readOnly && t('team.protection.readOnly')}
            </li>
          ))}
        </ol>
      ) : (
        <>
          <p className="text-text-secondary">{t('team.protection.preserve')}</p>
          {reviewable.has(result.state) && (
            <div className="flex flex-wrap gap-2">
              {result.members
                .filter(m => m.turnId)
                .map(m => (
                  <Button
                    className={actionClass + ' max-w-full'}
                    key={m.nodeId}
                    variant="outline"
                    size="sm"
                    disabled={busy || !active}
                    onClick={() => void inspect(m.nodeId)}
                  >
                    <GitCompareArrows aria-hidden />
                    <span className="truncate">
                      {t('team.protection.changes', {
                        name: graph.nodes.find(n => n.nodeId === m.nodeId)?.title,
                      })}
                    </span>
                  </Button>
                ))}
            </div>
          )}
        </>
      )}
      {busy && <p role="status">{t('team.protection.checking')}</p>}
      {error && <Notice alert>{t('team.protection.reviewError')}</Notice>}
      {changes && (
        <ModalDialog
          wide
          title={t('team.protection.review')}
          testId="workspace-changes"
          onClose={() => {
            if (!busy) {
              setConfirm(false)
              setChanges(undefined)
            }
          }}
        >
          <div className="mt-3 min-h-0 space-y-3 overflow-y-auto pr-2">
            <p className="break-all text-sm">
              {changes.branch} · {changes.baseCommit.slice(0, 12)} →{' '}
              {changes.head.slice(0, 12) || '—'}
            </p>
            <p className="break-all text-xs text-text-secondary">{changes.path}</p>
            <Notice alert={!['ready', 'applied', 'empty'].includes(changes.state)}>
              {t('team.protection.state.' + changes.state)} {changes.appliedBy ?? ''}
            </Notice>
            <p className="whitespace-pre-wrap break-all text-sm">{changes.files.join('\n')}</p>
            {changes.patch && (
              <pre className="max-h-72 overflow-auto rounded-md bg-muted p-3 font-mono text-xs">
                {changes.patch}
              </pre>
            )}
            {confirm && (
              <Notice alert>
                {t(reconciliation ? 'team.protection.reconcileHint' : 'team.protection.confirm')}{' '}
                <span className="break-all">{root.workspacePath}</span>
              </Notice>
            )}
          </div>
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setConfirm(false)
                setChanges(undefined)
              }}
            >
              {t('team.cancel')}
            </Button>
            {(changes.state === 'ready' || reconciliation) && (
              <Button
                type="button"
                size="sm"
                disabled={busy || !active}
                onClick={() => (confirm ? void inspect(changes.nodeId, true) : setConfirm(true))}
              >
                {t(
                  reconciliation
                    ? confirm
                      ? 'team.protection.confirmReconcile'
                      : 'team.protection.reconcile'
                    : confirm
                      ? 'team.protection.confirmApply'
                      : 'team.protection.apply'
                )}
              </Button>
            )}
          </div>
        </ModalDialog>
      )}
    </div>
  )
}
