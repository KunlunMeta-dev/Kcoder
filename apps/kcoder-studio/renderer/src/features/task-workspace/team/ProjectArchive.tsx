import { useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Archive, ArchiveRestore, ChevronRight, Square } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import { directoryStop, type DirectoryRow, type DirectoryRun } from './projectDirectory'
import { ProjectNetworkIcon } from './TeamIcons'
import { actionClass, Decision, Notice } from './TeamUi'

type Props = {
  project: DirectoryRow
  busy: boolean
  open: () => void
  changeArchive?: () => void
  run?: DirectoryRun
  current: () => boolean
}

function StopProject({ project, run, busy, current }: Props & { run: DirectoryRun }) {
  const { t } = useTranslation('taskWorkspace')
  const stop = useMemo(() => directoryStop(project, run), [project, run])
  const status = useSyncExternalStore(stop.subscribe, stop.status)
  const pending = status === 'pending' || status === 'retry'
  const [confirmation, setConfirmation] = useState<DirectoryRun>()
  const [failed, setFailed] = useState(false)
  const label = t('team.projectList.stopFor', { name: project.title })
  if (pending)
    return (
      <Notice alert>
        {t('team.workspaceRun.stopPending')}
        {status === 'retry' && run.canStop && (
          <Button
            size="sm"
            variant="outline"
            className={actionClass + ' mt-2 block'}
            data-testid={'team-list-stop-retry-' + project.workId}
            disabled={busy}
            onClick={() => {
              if (current()) stop.retry()
            }}
          >
            {t('team.workspaceRun.stopRetry')}
          </Button>
        )}
      </Notice>
    )
  if (!run.canStop)
    return run.state === 'stopping' ? <Notice>{t('team.workspaceRun.stopping')}</Notice> : null
  return (
    <>
      <Button
        data-testid={'team-list-stop-' + project.workId}
        size="sm"
        variant="ghost"
        className={actionClass}
        aria-label={label}
        aria-haspopup="dialog"
        disabled={busy}
        onClick={() => {
          setFailed(false)
          setConfirmation(run)
        }}
      >
        <Square aria-hidden />
        {t('team.workspaceRun.stop')}
      </Button>
      {status === 'review' ? (
        <Notice alert>{t('team.workspaceRun.stopReview')}</Notice>
      ) : (
        failed && <Notice alert>{t('team.projectList.stopUnavailable')}</Notice>
      )}
      {confirmation && (
        <ModalDialog
          title={t('team.workspaceRun.stopTitle')}
          testId="team-list-stop-confirm"
          onClose={() => setConfirmation(undefined)}
        >
          <p className="mt-3 text-sm font-medium [overflow-wrap:anywhere]">{project.title}</p>
          <p className="mt-2 text-sm text-text-secondary">{t('team.workspaceRun.stopHint')}</p>
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button
              className={actionClass}
              size="sm"
              variant="ghost"
              data-testid="team-list-stop-cancel"
              onClick={() => setConfirmation(undefined)}
            >
              {t('team.cancel')}
            </Button>
            <Button
              className={actionClass}
              size="sm"
              data-testid="team-list-stop-submit"
              disabled={busy}
              onClick={() => {
                setConfirmation(undefined)
                if (!current() || busy || stop.pending()) return
                if (
                  confirmation.graphId !== run.graphId ||
                  confirmation.graphRevision !== run.graphRevision ||
                  confirmation.runId !== run.runId ||
                  !stop.confirm(confirmation.runId)
                )
                  setFailed(true)
              }}
            >
              {t('team.workspaceRun.confirmStop')}
            </Button>
          </div>
        </ModalDialog>
      )}
    </>
  )
}

export function ProjectListItem(props: Props) {
  const { project, busy, open, run } = props
  const changeArchive = run ? undefined : props.changeArchive
  const { t, i18n } = useTranslation('taskWorkspace')
  const [confirm, setConfirm] = useState<DirectoryRow>()
  const trigger = useRef<HTMLButtonElement>(null)
  const description = useId()
  const { overview } = project
  const action = project.archived ? 'restore' : 'archive'
  const confirming =
    !!confirm && confirm.title === project.title && confirm.archived === project.archived
  const Icon = project.archived ? ArchiveRestore : Archive
  const label = t('team.directory.' + action)
  return (
    <li className="min-w-0">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 pr-2">
        <Button
          variant="ghost"
          data-testid={'team-open-' + project.workId}
          aria-label={project.title}
          aria-describedby={description}
          className="h-auto min-h-14 min-w-0 flex-1 basis-48 gap-3 px-3 py-3 text-left text-base"
          aria-disabled={busy}
          onClick={() => !busy && open()}
        >
          <ProjectNetworkIcon aria-hidden className="size-4 shrink-0 text-text-secondary" />
          <span className="min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere]">
            <span className="text-text-primary">{project.title}</span>
            <span
              id={description}
              className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-normal tabular-nums text-text-secondary"
            >
              {(project.retained || project.progressStale) && (
                <span className="font-medium text-text-primary">
                  {t('team.projectList.lastConfirmed')}
                </span>
              )}
              {overview ? (
                <>
                  <span>{t('team.projectList.mode.' + overview.mode)}</span>
                  <span>
                    {t('team.projectList.completed', {
                      completed: overview.completed,
                      total: overview.total,
                    })}
                  </span>
                  {overview.active && !overview.running && (
                    <span>{t('team.projectList.active')}</span>
                  )}
                  <span>{t('team.projectList.runningCount', { count: overview.running })}</span>
                  <span
                    className={overview.attention ? 'font-medium text-text-primary' : undefined}
                  >
                    {t('team.projectList.attentionCount', { count: overview.attention })}
                  </span>
                  {overview.updatedAtMs != null && (
                    <span>
                      {t('board.updated')} ·{' '}
                      {new Date(overview.updatedAtMs).toLocaleString(i18n.language)}
                    </span>
                  )}
                </>
              ) : (
                <>
                  <span>{t('team.projectList.unknown')}</span>
                  {!!project.updatedAtMs && (
                    <span>
                      {t('team.projectList.recordUpdated')} ·{' '}
                      {new Date(project.updatedAtMs).toLocaleString(i18n.language)}
                    </span>
                  )}
                </>
              )}
              {project.archiveUnknown && <span>{t('team.projectList.archiveUnknown')}</span>}
            </span>
          </span>
          <ChevronRight className="size-4 shrink-0" aria-hidden />
        </Button>
        {run && (
          <StopProject
            key={JSON.stringify([run.graphId, run.graphRevision, run.runId, run.canStop])}
            {...props}
            run={run}
          />
        )}
        {changeArchive && (
          <Button
            ref={trigger}
            data-testid={'team-' + action + '-' + project.workId}
            variant="ghost"
            size="sm"
            className={actionClass}
            aria-label={t('team.directory.' + action + 'For', { name: project.title })}
            aria-expanded={confirming}
            disabled={busy}
            onClick={() => setConfirm(confirming ? undefined : project)}
          >
            <Icon aria-hidden />
            {label}
          </Button>
        )}
      </div>
      {changeArchive && confirming && (
        <Decision
          label={label}
          icon={Icon}
          heading={t('team.directory.' + action + 'For', { name: project.title })}
          description={t(
            project.archived ? 'team.projectList.restoreHint' : 'team.directory.archiveHint'
          )}
          confirmLabel={label}
          disabled={busy}
          onCancel={() => {
            setConfirm(undefined)
            trigger.current?.focus()
          }}
          onConfirm={() => {
            setConfirm(undefined)
            changeArchive()
          }}
        />
      )}
    </li>
  )
}
