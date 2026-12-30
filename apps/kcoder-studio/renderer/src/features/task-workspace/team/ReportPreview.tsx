import { useEffect, useId, useRef, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { TeamAttempt, TeamGraph, TeamReply } from '@/kcoder/gateway/runtime/teamWork'
import { References } from './ProjectProgress'
import { actionClass } from './TeamUi'

interface Props {
  graph: TeamGraph
  attempt: TeamAttempt
  label: string
  read: () => Promise<TeamReply>
  current: () => boolean
  disabled: boolean
}

type Preview = {
  graph: TeamGraph
  loading?: boolean
  report?: TeamReply['artifact']
}

// A preview is scoped to one graph snapshot. It never populates the project review inputs.
export function ReportPreview({ graph, attempt, label, read, current, disabled }: Props) {
  const { t } = useTranslation('taskWorkspace')
  const id = useId()
  const [value, setValue] = useState<Preview>()
  const request = useRef(0)
  useEffect(
    () => () => {
      request.current++
    },
    [graph]
  )
  const preview = value?.graph === graph ? value : undefined
  const report = preview?.report
  const toggle = async () => {
    const next = ++request.current
    if (report || preview?.loading) {
      setValue(undefined)
      return
    }
    if (!current()) return
    setValue({ graph, loading: true })
    try {
      const reply = await read()
      if (!current() || next !== request.current) return
      const result = reply.artifact
      if (
        reply.refused ||
        reply.graph?.threadId !== graph.threadId ||
        reply.graph.workId !== graph.workId ||
        reply.graph.graphId !== graph.graphId ||
        reply.graph.graphRevision !== graph.graphRevision ||
        result?.nodeId !== attempt.nodeId ||
        result.attemptId !== attempt.attemptId ||
        result.generation !== attempt.generation ||
        !['unreviewed', 'rejected', 'approved'].includes(result.review) ||
        !['verified', 'legacy'].includes(result.integrity) ||
        !result.text.trim()
      )
        throw Error('TEAM_REPORT_UNAVAILABLE')
      setValue({ graph, report: result })
    } catch {
      if (next === request.current && current()) setValue({ graph })
    }
  }
  const Icon = report || preview?.loading ? ChevronDown : ChevronRight
  return (
    <div className="min-w-0">
      <Button
        data-testid={'team-report-' + attempt.nodeId}
        size="sm"
        className={actionClass}
        variant="outline"
        aria-expanded={!!report || !!preview?.loading}
        aria-controls={id}
        aria-label={t(report || preview?.loading ? 'team.report.hideFor' : 'team.report.viewFor', {
          name: label,
        })}
        disabled={disabled && !report && !preview?.loading}
        onClick={() => void toggle()}
      >
        <Icon aria-hidden />
        {t(
          preview?.loading
            ? 'team.report.loading'
            : report
              ? 'team.report.hide'
              : 'team.report.view'
        )}
      </Button>
      <div id={id} aria-busy={!!preview?.loading}>
        {report && (
          <article className="mt-2 min-w-0 space-y-2 rounded-lg bg-surface px-4 py-3">
            <h5 className="text-xs font-medium text-text-secondary">
              {t('team.attempt', { generation: report.generation })} ·{' '}
              {t('team.report.' + report.review)}
            </h5>
            {report.integrity === 'legacy' && (
              <p className="text-xs text-text-secondary">{t('team.report.legacy')}</p>
            )}
            <p className="max-h-80 min-w-0 select-text overflow-y-auto whitespace-pre-wrap text-base leading-relaxed [overflow-wrap:anywhere]">
              {report.text}
            </p>
            <References items={{ attempt: report.attemptId, artifact: report.sha256 }} />
          </article>
        )}
        {preview && !preview.loading && !report && (
          <p role="alert" className="mt-1 text-sm text-text-secondary">
            {t('team.report.unavailable')}
          </p>
        )}
      </div>
    </div>
  )
}
