import { useRef, useState } from 'react'
import { Download, Fingerprint, Signature } from 'lucide-react'
import {
  FeedbackSealIcon,
  ReviewBaseIcon,
  ReviewIdentityIcon,
  SignedVerdictIcon,
} from './TeamIcons'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { downloadLink } from '@/kcoder/downloadLink'
import type { TeamReply } from '@/kcoder/gateway/runtime/teamWork'
import { actionClass, Decision, Notice, TeamSelect } from './TeamUi'
import { type Link, stateOf } from './feedbackEvidence'
import styles from './FeedbackDesk.module.css'

export type ReviewChoice = 'approve' | 'return'
type Props = {
  link: Link
  outputs?: TeamReply['outputs']
  disabled: boolean
  submit: (decision: ReviewChoice, proof: File) => void
}
async function saveChallenge(ticket: string, decision: ReviewChoice) {
  const url = URL.createObjectURL(
    new Blob([ticket + '\n' + decision], { type: 'text/plain;charset=utf-8' })
  )
  let native = false
  try {
    const download = document.createElement('a')
    download.href = url
    download.download = 'kcoder-review-' + decision + '.txt'
    const receipt = downloadLink(download)
    if (receipt) {
      native = true
      const result = await receipt
      if (
        result.filename !== download.download ||
        !['completed', 'cancelled'].includes(result.status)
      )
        throw new Error('Unconfirmed review file download')
    }
  } finally {
    // The Desktop download may remain pending while the user selects a path.
    if (native) URL.revokeObjectURL(url)
    else window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

export function FeedbackReview(props: Props) {
  return <BoundFeedbackReview key={props.link.view.challenge ?? 'read'} {...props} />
}

function BoundFeedbackReview({ link, outputs, disabled, submit }: Props) {
  const { t } = useTranslation('taskWorkspace')
  const [choice, choose] = useState<ReviewChoice>('approve')
  const [proof, setProof] = useState<File>()
  const [issue, setIssue] = useState<'fileError' | 'downloadError'>()
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const controlsDisabled = disabled || !!proof || saving
  const file = useRef<HTMLInputElement>(null)
  const { view, graph } = link
  const { assignment: a, receipt: r } = view.record
  const { spec } = a
  const ticket = view.challenge
  const status = stateOf(link)
  const signing = status === 'awaiting' && ticket && outputs?.length === 2
  return (
    <article data-testid="feedback-detail" className={styles.detail}>
      <div className={styles.line}>
        <h4 className={styles.tag}>
          <ReviewBaseIcon aria-hidden />
          {spec.issue} · {spec.sources.join(' · ')}
        </h4>
        <span className={styles.pill} data-kind={status}>
          {t('feedback.desk.state.' + status)}
        </span>
      </div>
      <dl className={styles.identity}>
        <div>
          <dt>{t('feedback.desk.source')}</dt>
          <dd>
            {spec.path} · L{spec.line}
          </dd>
        </div>
        <div>
          <dt>{t('feedback.desk.grade')}</dt>
          <dd>
            {spec.grade} · {t('feedback.desk.grades.' + spec.grade)}
          </dd>
        </div>
        <div>
          <dt>{t('feedback.desk.base')}</dt>
          <dd className="font-mono">{a.base.slice(0, 12)}</dd>
        </div>
        <div>
          <dt>{t('feedback.desk.head')}</dt>
          <dd className="font-mono">{view.head?.slice(0, 12) ?? '—'}</dd>
        </div>
      </dl>
      {status === 'linked' && <p className={styles.hint}>{t('feedback.desk.next')}</p>}
      {status === 'stale' && <Notice alert>{t('feedback.desk.staleHint')}</Notice>}
      {outputs?.length === 2 && (
        <div className={styles.reports}>
          {['implement', 'review'].map(node => {
            const output = outputs.find(row => row.nodeId === node)
            return (
              <section key={node}>
                <h5 className="font-semibold">{t('feedback.' + node)}</h5>
                <p className="select-text whitespace-pre-wrap">{output?.text}</p>
                <code className={styles.hint}>{output?.attemptId.slice(0, 16)}</code>
              </section>
            )
          })}
        </div>
      )}
      <div className={styles.line}>
        <div className={styles.tag}>
          <ReviewIdentityIcon aria-hidden />
          {t('feedback.desk.verifier')}
        </div>
        <span className="select-text">{a.reviewer}</span>
      </div>
      <details className={styles.ids}>
        <summary>
          <Fingerprint aria-hidden className="mr-2 size-4 shrink-0" />
          {t('feedback.desk.refs')}
        </summary>
        <dl>
          {Object.entries({
            graph: graph.graphId,
            parent: a.parentId,
            version: a.parentRevision,
            fingerprint: spec.sourceDigest,
            content: spec.fileDigest,
            base: a.base,
            head: view.head,
            publicKey: a.reviewerKey,
            result: graph.resultId,
            receipt: r?.requestId,
            reviewedHead: r?.head,
            reviewedRevision: r?.revision,
          }).map(
            ([key, value]) =>
              value != null && (
                <div key={key}>
                  <dt>{t('feedback.desk.' + key)}</dt>
                  <dd>{value}</dd>
                </div>
              )
          )}
        </dl>
      </details>
      {signing && ticket && (
        <>
          <p className={styles.hint}>{t('feedback.desk.independent')}</p>
          <div className={styles.line}>
            <label className={styles.field}>
              <span>{t('feedback.desk.verdict')}</span>
              <TeamSelect
                value={choice}
                aria-label={t('feedback.desk.verdict')}
                disabled={controlsDisabled}
                onChange={e => {
                  choose(e.target.value as ReviewChoice)
                  setIssue(undefined)
                }}
              >
                <option value="approve">{t('feedback.desk.approve')}</option>
                <option value="return">{t('feedback.desk.return')}</option>
              </TeamSelect>
            </label>
            <Button
              variant="outline"
              size="sm"
              className={actionClass}
              disabled={controlsDisabled}
              aria-busy={saving}
              onClick={async () => {
                if (savingRef.current) return
                savingRef.current = true
                setIssue(undefined)
                setSaving(true)
                try {
                  await saveChallenge(ticket, choice)
                } catch {
                  setIssue('downloadError')
                } finally {
                  savingRef.current = false
                  setSaving(false)
                }
              }}
            >
              <Download aria-hidden />
              {t('feedback.desk.export')}
            </Button>
            <Button
              size="sm"
              className={actionClass}
              disabled={controlsDisabled}
              onClick={() => file.current?.click()}
            >
              <SignedVerdictIcon aria-hidden />
              {t('feedback.desk.attach')}
            </Button>
            <input
              type="file"
              ref={file}
              hidden
              accept=".sig"
              data-testid="feedback-signature-file"
              aria-label={t('feedback.desk.attach')}
              disabled={controlsDisabled}
              onChange={event => {
                const selected = event.target.files?.[0]
                event.target.value = ''
                if (selected && !controlsDisabled && !savingRef.current) {
                  const valid = selected.name.endsWith('.sig') && selected.size === 64
                  setIssue(valid ? undefined : 'fileError')
                  if (valid) setProof(selected)
                }
              }}
            />
          </div>
          {issue && <Notice alert>{t('feedback.desk.' + issue)}</Notice>}
          {proof && (
            <Decision
              label={t('team.confirm')}
              heading={t('feedback.desk.checkSignature')}
              icon={choice === 'return' ? Signature : FeedbackSealIcon}
              disabled={disabled}
              danger={choice === 'return'}
              description={t('feedback.desk.confirm', {
                actor: a.reviewer,
                decision: t('feedback.desk.' + choice),
                revision: graph.graphRevision,
                commit: view.head?.slice(0, 12),
              })}
              confirmLabel={t('feedback.desk.apply')}
              onCancel={() => setProof(undefined)}
              onConfirm={() => {
                setProof(undefined)
                submit(choice, proof)
              }}
            />
          )}
        </>
      )}
    </article>
  )
}
