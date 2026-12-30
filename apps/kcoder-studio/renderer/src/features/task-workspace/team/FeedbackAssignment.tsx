import { useRef } from 'react'
import { GitBranchPlus } from 'lucide-react'
import { AssignmentPriorityIcon, SourceLinesIcon } from './TeamIcons'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { actionClass, fieldClass, TeamSelect } from './TeamUi'
import { feedbackAssignment, grades, type Selection } from './feedbackEvidence'
import type { FeedbackGroup } from './feedback'
import type { TeamGraph } from '@/kcoder/gateway/runtime/teamWork'
import styles from './FeedbackDesk.module.css'

type Props = {
  graph: TeamGraph
  labels?: Map<string, string>
  item: FeedbackGroup
  value: Selection
  disabled: boolean
  confirmed: boolean
  confirm: (v: boolean) => void
  change: (v: Partial<Selection>) => void
  choose: (file: File) => void
  submit: () => void
}
export function FeedbackAssignment({
  graph,
  labels,
  item,
  value,
  disabled,
  confirmed,
  confirm,
  change,
  choose,
  submit,
}: Props) {
  const { t } = useTranslation('taskWorkspace')
  const file = useRef<HTMLInputElement>(null)
  const nodes = graph.nodes.filter(n => n.scopeRef !== 'prepare')
  const line = Number(value.line)
  const lines = value.file?.lines
  const validLine = !!lines?.[line - 1]?.trim()
  const start = Math.max(0, line - 2)
  const ready = !!feedbackAssignment(graph, item, value)
  const assignment = (role: 'implement' | 'review') => {
    const label = t('feedback.' + role)
    return (
      <label className={styles.field}>
        <span>{label}</span>
        <TeamSelect
          aria-label={label}
          disabled={disabled}
          value={value[role]}
          onChange={e => change({ [role]: e.target.value })}
        >
          <option value="">{t('feedback.desk.select')}</option>
          {nodes.map(n => (
            <option
              key={n.nodeId}
              value={n.nodeId}
              disabled={n.nodeId === value[role === 'implement' ? 'review' : 'implement']}
            >
              {labels?.get(n.nodeId) ?? n.title ?? n.nodeId}
            </option>
          ))}
        </TeamSelect>
      </label>
    )
  }
  return (
    <section className={styles.form} data-testid="feedback-assignment">
      <div className={styles.line}>
        <div className={styles.tag}>
          <SourceLinesIcon aria-hidden />
          {t('feedback.desk.source')}
        </div>
        <Button
          size="sm"
          className={actionClass}
          variant="outline"
          disabled={disabled}
          onClick={() => file.current?.click()}
        >
          {t(value.file ? 'feedback.desk.replace' : 'feedback.desk.choose')}
        </Button>
        <input
          type="file"
          hidden
          aria-label={t('feedback.desk.choose')}
          data-testid="feedback-source-file"
          ref={file}
          disabled={disabled}
          onChange={event => {
            const selected = event.target.files?.[0]
            event.target.value = ''
            if (selected) choose(selected)
          }}
        />
      </div>
      {value.file ? (
        <>
          <div className={styles.path}>
            <label className={styles.field}>
              <span>{t('feedback.desk.path')}</span>
              <input
                className={fieldClass}
                disabled={disabled}
                maxLength={256}
                value={value.path}
                onChange={e => change({ path: e.target.value })}
              />
            </label>
            <label className={styles.field}>
              <span>{t('feedback.desk.line')}</span>
              <input
                type="number"
                min={1}
                max={lines?.length}
                disabled={disabled}
                value={value.line}
                aria-invalid={!validLine}
                className={fieldClass}
                onChange={e => change({ line: e.target.value })}
              />
            </label>
          </div>
          {validLine ? (
            <div className={styles.code} aria-label={t('feedback.desk.preview')} role="group">
              {lines?.slice(start, line + 1).map((text, i) => (
                <div key={i + start} data-active={i + start + 1 === line}>
                  <span aria-hidden>{i + start + 1}</span>
                  <code>
                    {text.slice(0, 300)}
                    {text.length > 300 ? '…' : ''}
                  </code>
                </div>
              ))}
            </div>
          ) : (
            <p role="status" className="text-xs text-warning">
              {t('feedback.desk.lineMissing')}
            </p>
          )}
          <div className={styles.fingerprint}>
            <span>{t('feedback.desk.content')}</span>
            <code>{value.file.digest.slice(0, 16)}</code>
          </div>
        </>
      ) : (
        <p className={styles.hint}>{t('feedback.desk.local')}</p>
      )}
      <div className={styles.tag}>
        <AssignmentPriorityIcon aria-hidden />
        {t('feedback.desk.assignees')}
      </div>
      <div className={styles.controls}>
        <label className={styles.field}>
          <span>{t('feedback.desk.grade')}</span>
          <TeamSelect
            aria-label={t('feedback.desk.grade')}
            disabled={disabled}
            value={value.grade}
            onChange={e => change({ grade: e.target.value as Selection['grade'] })}
          >
            <option value="">{t('feedback.desk.ungraded')}</option>
            {grades.map(g => (
              <option value={g} key={g}>
                {g} · {t('feedback.desk.grades.' + g)}
              </option>
            ))}
          </TeamSelect>
        </label>
        {assignment('implement')}
        {assignment('review')}
      </div>
      <p className={styles.hint}>{t('feedback.desk.beforeAssign')}</p>
      <div className={styles.approval}>
        <label>
          <input
            type="checkbox"
            checked={confirmed && ready}
            disabled={disabled || !ready}
            onChange={e => confirm(e.target.checked)}
          />
          {t('feedback.reviewed')}
        </label>
        <Button
          size="sm"
          className={actionClass}
          disabled={disabled || !ready || !confirmed}
          onClick={submit}
        >
          <GitBranchPlus aria-hidden />
          {t('feedback.save')}
        </Button>
      </div>
    </section>
  )
}
