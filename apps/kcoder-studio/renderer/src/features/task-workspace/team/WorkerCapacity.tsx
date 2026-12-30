import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { type LucideIcon } from 'lucide-react'
import {
  QuotaAccountIcon,
  QuotaMachineIcon,
  QuotaProjectIcon,
  QuotaRefreshIcon,
  QuotaRoleIcon,
} from './TeamIcons'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { captureAccountContextRevision } from '@/kcoder/accountContextEvents'
import type { TeamReply, TeamGraph } from '@/kcoder/gateway/runtime/teamWork'
import { actionClass, Notice } from './TeamUi'
import styles from './WorkerCapacity.module.css'

type View = NonNullable<TeamReply['capacity']>
type Props = {
  graph: TeamGraph
  labels?: Map<string, string>
  deviceId: string
  active: boolean
  isCurrent: () => boolean
  read: (graphId: string) => Promise<TeamReply | undefined>
}

function Quota({
  name,
  row,
  icon: Icon,
}: {
  name: string
  row: View['project']
  icon?: LucideIcon
}) {
  const { t } = useTranslation('taskWorkspace')
  const remaining = row.budget - row.used
  return (
    <div className={styles.quota}>
      <div className="flex min-w-0 items-center gap-2 text-text-secondary">
        {Icon && <Icon aria-hidden className="size-4 shrink-0" />}
        <span className="min-w-0 truncate" title={name}>
          {name}
        </span>
      </div>
      <div className="flex items-baseline gap-2">
        <strong className="text-2xl font-semibold tabular-nums">
          {row.active}
          <span className="text-base font-normal text-text-secondary"> / {row.slots}</span>
        </strong>
        <span className="text-xs text-text-secondary">{t('team.budget.inUse')}</span>
      </div>
      <progress
        max={row.budget}
        value={remaining}
        aria-label={
          name + ' · ' + t('team.budget.remaining', { left: remaining, total: row.budget })
        }
      />
      <span className="text-xs tabular-nums text-text-secondary">
        {t('team.budget.remaining', { left: remaining, total: row.budget })}
      </span>
    </div>
  )
}

export function WorkerCapacity({ graph, labels, deviceId, active, isCurrent, read }: Props) {
  const { t } = useTranslation('taskWorkspace')
  const [value, setValue] = useState<View>()
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const flight = useRef(0)
  const current =
    value?.graphId === graph.graphId && value.graphRevision === graph.graphRevision
      ? value
      : undefined
  const refresh = async () => {
    if (!active || busy || !isCurrent() || document.hidden) return
    const seq = ++flight.current
    const valid = captureAccountContextRevision()
    setBusy(true)
    const result = await read(graph.graphId)
    if (seq !== flight.current || !valid(deviceId) || !isCurrent()) return
    setBusy(false)
    const latest = result?.capacity
    const usable =
      latest?.graphId === graph.graphId &&
      latest.graphRevision >= graph.graphRevision &&
      !result?.refused
    setValue(usable ? latest : undefined)
    setFailed(!usable)
  }
  const observe = useEffectEvent(refresh)
  useEffect(() => {
    const first = window.setTimeout(observe, 0)
    const tick = graph.state === 'running' ? window.setInterval(observe, 4000) : undefined
    const restore = () => {
      if (!document.hidden) void observe()
    }
    document.addEventListener('visibilitychange', restore)
    return () => {
      window.clearTimeout(first)
      window.clearInterval(tick)
      document.removeEventListener('visibilitychange', restore)
    }
  }, [graph.graphId, graph.state])
  useEffect(
    () => () => {
      flight.current++
    },
    []
  )
  const latest = current?.meters ?? []
  return (
    <section data-testid="team-capacity" aria-busy={busy} className="min-w-0 space-y-4 text-sm">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h3 className="text-base font-semibold">{t('team.budget.heading')}</h3>
          <p className="text-xs text-text-secondary">{t('team.budget.scope')}</p>
        </div>
        <Button
          className={actionClass}
          size="sm"
          variant="outline"
          disabled={!active || busy}
          onClick={() => void refresh()}
        >
          <QuotaRefreshIcon aria-hidden />
          {t('team.budget.refresh')}
        </Button>
      </div>
      {failed && <Notice alert>{t('team.capacityUnavailable')}</Notice>}
      {!current && !failed && (
        <p role="status" className="text-xs text-text-secondary">
          {t(busy ? 'team.budget.loading' : 'team.budget.refreshHint')}
        </p>
      )}
      {current && (
        <>
          <div className={styles.summary}>
            <span className="font-medium">{t('team.budget.state.' + current.reason)}</span>
            <dl>
              {(['waiting', 'approvals', 'unresolved'] as const).map(key => (
                <div key={key}>
                  <dt>{t('team.budget.' + key)}</dt>
                  <dd className="font-semibold tabular-nums">{current[key]}</dd>
                </div>
              ))}
            </dl>
          </div>
          <div className={styles.quotas} data-testid="team-capacity-quotas">
            <Quota row={current.account} icon={QuotaAccountIcon} name={t('team.budget.account')} />
            <Quota row={current.project} icon={QuotaProjectIcon} name={t('team.budget.project')} />
            <Quota row={current.machine} icon={QuotaMachineIcon} name={t('team.budget.machine')} />
            {current.roles.map((r, i) => (
              <Quota
                key={r.role ?? 'default'}
                icon={i === 0 ? QuotaRoleIcon : undefined}
                row={r.usage}
                name={
                  r.role ? t('team.budget.expert', { name: r.role }) : t('team.budget.defaultRole')
                }
              />
            ))}
          </div>
          <div className="space-y-2 pt-1">
            <h4 className="font-medium">{t('team.budget.charges')}</h4>
            <p className="text-xs text-text-secondary">{t('team.budget.hint')}</p>
          </div>
          {latest.length === 0 && <p className={styles.empty}>{t('team.budget.empty')}</p>}
          {latest.length > 0 && (
            <ol className={styles.history}>
              {graph.attempts.map(attempt => {
                const meter = latest.find(row => row.attemptId === attempt.attemptId)
                if (!meter) return null
                const { price, usage, estimatedMicros } = meter
                return (
                  <li key={attempt.attemptId}>
                    <div className="min-w-0 space-y-1">
                      <p className="font-medium">{labels?.get(attempt.nodeId) ?? attempt.nodeId}</p>
                      <p className="text-xs text-text-secondary">
                        {t('team.attempt', { generation: attempt.generation })} ·{' '}
                        {t(meter.automatic ? 'team.budget.auto' : 'team.budget.fixed')}
                      </p>
                    </div>
                    <div className="min-w-0 space-y-1">
                      <p className="select-text">
                        {meter.provider} · {meter.model}
                      </p>
                      <p className="text-xs text-text-secondary">
                        {usage
                          ? t('team.budget.tokens', {
                              input: usage.inputTokens,
                              output: usage.outputTokens,
                            })
                          : t('team.budget.unmetered')}
                      </p>
                    </div>
                    <div className="min-w-0 space-y-1">
                      <p className="font-medium tabular-nums">
                        {price && estimatedMicros != null
                          ? t('team.budget.estimate', {
                              value: price.currency + ' ' + (estimatedMicros / 1000000).toFixed(6),
                            })
                          : t('team.budget.unknown')}
                      </p>
                      <span className="text-xs text-text-secondary">
                        {price
                          ? t('team.budget.tariff', {
                              version: price.version,
                              date: new Date(price.observedAt * 1000).toISOString().slice(0, 10),
                            })
                          : t('team.budget.unpriced')}
                      </span>
                    </div>
                  </li>
                )
              })}
            </ol>
          )}
        </>
      )}
    </section>
  )
}
