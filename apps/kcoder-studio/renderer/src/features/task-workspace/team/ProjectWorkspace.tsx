import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from 'react'
import { subscribeLocalExecutorEvents } from '@/host/localExecutor'
import { captureAccountContextRevision } from '@/kcoder/accountContextEvents'
import { validTeamChange } from '@/kcoder/gateway/runtime/teamChanges'
import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import { useTranslation } from '@/hooks/useTranslation'
import { CombinedReview, type IntegrationAction } from './CombinedReview'
import { ExecutionSite, type SiteAction } from './ExecutionSite'
import { WorkerCapacity } from './WorkerCapacity'
import { WorkerHost } from './WorkerHost'
import { KnowledgeLibrary, type LibraryAction } from './KnowledgeLibrary'
import { ProjectNotebook } from './ProjectNotebook'
import { FeedbackDesk } from './FeedbackDesk'
import { isFollowup } from './feedbackEvidence'
import { Button } from '@/components/ui/button'
import { actionClass } from './TeamUi'
import type { TeamReply } from '@/kcoder/gateway/runtime/teamWork'
import { siteAttempts } from './projectProgressModel'
import { KnowledgeFeedbackPilot, type PilotProps } from './KnowledgeFeedbackPilot'
import styles from './TeamWorkbench.module.css'

// Each project view has its own silhouette on the same 20-unit stroke grid.
function ViewIcon({
  name,
}: {
  name: PilotProps['tab'] | 'site' | 'integration' | 'capacity' | 'peer'
}) {
  return (
    <svg
      aria-hidden="true"
      className="size-4 shrink-0"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {name === 'overview' && (
        <>
          <rect x="2" y="3" width="16" height="14" rx="2.5" />
          <path d="M2 7.5h16M8 7.5V17" />
        </>
      )}
      {name === 'integration' && (
        <>
          <path d="M10 2.5 18 7l-8 4.5L2 7z" />
          <path d="m2 12 8 4.5 8-4.5M10 11.5v5" />
        </>
      )}
      {name === 'site' && (
        <>
          <path d="M7 3H4a1 1 0 0 0-1 1v3m10-4h3a1 1 0 0 1 1 1v3M3 13v3a1 1 0 0 0 1 1h3m6 0h3a1 1 0 0 0 1-1v-3" />
          <path d="m6 8 4-2.25L14 8v4l-4 2.25L6 12V8Zm0 0 4 2.2L14 8m-4 2.2v4" />
        </>
      )}
      {name === 'check' && (
        <>
          <path d="M3 5h7m0 0-3-3m3 3L7 8m-4 0v5a2 2 0 0 0 2 2h3" />
          <path d="m11 14 2.4 2.4L18 11" />
          <circle cx="15.5" cy="5" r="2" />
        </>
      )}
      {name === 'knowledge' && (
        <>
          <path d="M3 15.5V5a2.5 2.5 0 0 1 2.5-2.5H17V13H5.5a2.5 2.5 0 0 0 0 5H17m-1-5v5" />
          <path d="M9 2.5v6.7l2.5-1.8L14 9.2V2.5" />
        </>
      )}
      {name === 'capacity' && (
        <>
          <path d="M3.7 15.4a8 8 0 1 1 12.6 0H3.7Z" />
          <path d="M10 4v2M4 10h2m8 0h2M10 12l3-5" />
          <circle cx="10" cy="13" r="1" />
        </>
      )}
      {name === 'peer' && (
        <>
          <rect x="2" y="2.5" width="16" height="9" rx="2.2" />
          <path d="M5 6.8h.5m3.5 0h6M10 11.5v5m-6 0h12" />
        </>
      )}
      {name === 'feedback' && (
        <>
          <path d="M5 3h10a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3h-5L5 18v-3a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3Z" />
          <path d="M6 9h1.5L9 6l2 6 1.5-3H14" />
        </>
      )}
    </svg>
  )
}

type Props = Omit<PilotProps, 'tab' | 'onOverview'> & {
  children: ReactNode
  onLeaveOverview?: () => void
  events?: boolean
  siteAction?: SiteAction
  integrationAction?: IntegrationAction
  capacityAction?: (graphId: string) => Promise<TeamReply | undefined>
  deliveryDraft?: boolean
  peerCheck?: boolean
  libraryAction?: LibraryAction
  notebook?: boolean
  feedback?: boolean
  readProgress?: (signal: AbortSignal) => Promise<void>
}

export function ProjectWorkspace({
  children,
  onLeaveOverview,
  readProgress,
  siteAction,
  integrationAction,
  capacityAction,
  deliveryDraft,
  peerCheck,
  libraryAction,
  notebook,
  feedback,
  events,
  ...props
}: Props) {
  const { t } = useTranslation('taskWorkspace')
  const id = useId()
  const { graph, localCheck, knowledge } = props
  const siteAvailable = !!siteAction && siteAttempts(graph).length > 0
  const [siteVisit, setSiteVisit] = useState(0)
  const tabs = [
    { key: 'overview', title: t('team.overview'), enabled: true },
    {
      key: 'integration',
      title: t('team.combine.title'),
      enabled:
        !!integrationAction &&
        !!graph.resultId &&
        graph.nodes.length >= 2 &&
        ['waiting_review', 'completed', 'stopped'].includes(graph.state),
    },
    { key: 'site', title: t('team.site.title'), enabled: siteAvailable },
    { key: 'capacity', title: t('team.budget.title'), enabled: !!capacityAction },
    { key: 'check', title: t('feedback.probe'), enabled: localCheck },
    { key: 'peer', title: t('team.peer.title'), enabled: !!peerCheck },
    {
      key: 'knowledge',
      title: t(libraryAction ? 'team.library.title' : 'feedback.knowledge'),
      enabled: !!libraryAction || (knowledge && graph.state === 'completed' && !!graph.resultId),
    },
    { key: 'feedback', title: t('feedback.title'), enabled: true },
  ] as const
  const visible = tabs.filter(tab => tab.enabled)
  type Key = (typeof tabs)[number]['key']
  const [selection, setSelection] = useState<Key>('overview')
  const tab = visible.some(item => item.key === selection) ? selection : 'overview'
  const { deviceId, workspacePath, threadId, workId } = props.root
  const { graphId, graphRevision } = graph
  const running = graph.state === 'running'
  const watching = tab === 'overview' && props.active && !!readProgress && (running || events)
  // The panel is keyed by graphId. Retain a newer hint while a slower read
  // commits an intermediate revision and restarts the effect.
  const observed = useRef({ hint: 0, requested: 0 })
  const current = useEffectEvent(() => watching && props.isCurrent())
  const read = useEffectEvent(async (signal: AbortSignal) => {
    if (watching && props.isCurrent()) await readProgress?.(signal)
  })
  useEffect(() => {
    if (!watching) return
    const controller = new AbortController()
    const account = captureAccountContextRevision()
    const watermark = observed.current
    let inFlight = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let expedited = false
    const valid = () => !controller.signal.aborted && current() && account(deviceId)
    const schedule = () => {
      if (!valid() || inFlight || expedited) return
      const changed = watermark.hint > Math.max(graphRevision, watermark.requested)
      if (!changed && (!running || timer)) return
      if (timer) clearTimeout(timer)
      expedited = changed
      timer = setTimeout(update, changed ? 80 : 4000)
    }
    const update = async () => {
      timer = undefined
      expedited = false
      // Loopback and private Gateways are reachable without a default network
      // route. The scoped read, not the system Internet hint, determines availability.
      if (!valid() || document.hidden) return
      inFlight = true
      watermark.requested = watermark.hint
      try {
        await read(controller.signal)
      } finally {
        inFlight = false
        schedule()
      }
    }
    const subscription = events
      ? subscribeLocalExecutorEvents(({ event, payload }) => {
          if (
            !valid() ||
            event !== 'response.team.changed' ||
            payload.deviceId !== deviceId ||
            typeof payload.workspacePath !== 'string' ||
            !sameWorkspacePath(payload.workspacePath, workspacePath)
          )
            return
          const change = payload.change
          if (
            !validTeamChange(change) ||
            change.threadId !== threadId ||
            change.workId !== workId ||
            change.graphId !== graphId ||
            change.graphRevision <= Math.max(graphRevision, watermark.hint)
          )
            return
          watermark.hint = change.graphRevision
          schedule()
        })
      : undefined
    document.addEventListener('visibilitychange', schedule)
    window.addEventListener('online', schedule)
    schedule()
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', schedule)
      window.removeEventListener('online', schedule)
      void subscription?.then(
        unlisten => unlisten(),
        () => {}
      )
    }
  }, [watching, running, events, graphId, graphRevision, deviceId, workspacePath, threadId, workId])
  const select = (next: Key, focus = false) => {
    if (next !== 'overview') onLeaveOverview?.()
    if (next === 'site' && tab !== next) setSiteVisit(value => value + 1)
    setSelection(next)
    if (focus) document.getElementById(id + next)?.focus()
  }
  return (
    <div className="min-w-0 space-y-5">
      <div className={styles.tabs} role="tablist" aria-label={t('team.views')}>
        {visible.map(({ key, title }, index) => (
          <button
            type="button"
            key={key}
            id={id + key}
            role="tab"
            aria-selected={tab === key}
            aria-controls={id + '-view'}
            tabIndex={tab === key ? 0 : -1}
            className="text-sm font-medium"
            onClick={() => select(key)}
            onKeyDown={event => {
              let next: number
              if (event.key === 'ArrowRight') next = (index + 1) % visible.length
              else if (event.key === 'ArrowLeft')
                next = (index + visible.length - 1) % visible.length
              else if (event.key === 'Home') next = 0
              else if (event.key === 'End') next = visible.length - 1
              else return
              event.preventDefault()
              select(visible[next].key, true)
            }}
          >
            <ViewIcon name={key} />
            {title}
          </button>
        ))}
      </div>
      <div id={id + '-view'} role="tabpanel" aria-labelledby={id + tab} className="min-w-0">
        {tab === 'overview' &&
          feedback &&
          isFollowup(graph) &&
          graph.state === 'waiting_review' && (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-surface px-3 py-2 text-sm">
              {t('team.feedbackReviewerRequired')}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={actionClass}
                onClick={() => select('feedback', true)}
              >
                {t('feedback.desk.verification')}
              </Button>
            </div>
          )}
        {tab === 'overview' && children}
        {siteAction && siteAvailable && (
          <ExecutionSite
            visit={siteVisit}
            graph={graph}
            deviceId={deviceId}
            labels={props.labels}
            active={props.active}
            isCurrent={props.isCurrent}
            visible={tab === 'site'}
            perform={siteAction}
          />
        )}
        {tab === 'integration' && integrationAction && (
          <CombinedReview
            graph={graph}
            labels={props.labels}
            perform={integrationAction}
            deliveryDraft={deliveryDraft}
            active={props.active}
            isCurrent={props.isCurrent}
            deviceId={deviceId}
          />
        )}
        {tab === 'capacity' && capacityAction && (
          <WorkerCapacity
            graph={graph}
            active={props.active}
            isCurrent={props.isCurrent}
            deviceId={deviceId}
            labels={props.labels}
            read={capacityAction}
          />
        )}
        {tab === 'peer' && peerCheck && (
          <WorkerHost
            key={graph.graphId}
            root={props.root}
            graph={graph}
            labels={props.labels}
            active={props.active}
            isCurrent={props.isCurrent}
          />
        )}
        {tab === 'knowledge' && libraryAction && (
          <ProjectNotebook key={graph.graphId} enabled={notebook} {...props}>
          <KnowledgeLibrary
            key={graph.graphId}
            graph={graph}
            active={props.active}
            isCurrent={props.isCurrent}
            deviceId={deviceId}
            labels={props.labels}
            perform={libraryAction}
          >
            {graph.state === 'completed' && (
              <KnowledgeFeedbackPilot
                key={graph.graphRevision}
                {...props}
                tab="knowledge"
                onOverview={() => select('overview', true)}
              />
            )}
          </KnowledgeLibrary>
          </ProjectNotebook>
        )}
        {feedback && <FeedbackDesk key={graph.graphId} {...props} open={tab === 'feedback'} />}
        {tab !== 'site' &&
          !(tab === 'feedback' && feedback) &&
          tab !== 'integration' &&
          tab !== 'capacity' &&
          tab !== 'peer' &&
          !(tab === 'knowledge' && libraryAction) && (
            <KnowledgeFeedbackPilot
              key={graph.graphRevision}
              {...props}
              tab={tab}
              onOverview={() => select('overview', true)}
            />
          )}
      </div>
    </div>
  )
}
