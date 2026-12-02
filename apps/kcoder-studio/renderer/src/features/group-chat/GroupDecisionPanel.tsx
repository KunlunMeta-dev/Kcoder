import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { currentDecisionReveal, decisionArbiter } from './groupRoomPresentation'
import { resolutionSource } from './groupRoomRecord'
import type {
  Decision,
  DecisionOptionEdit,
  DecisionReveal,
  DecisionRevisionRef,
  GroupRoomState,
  PublicGroupEvent,
} from '../../../../shared/generated/contracts'

interface Props {
  room: GroupRoomState
  events: readonly PublicGroupEvent[]
  writable: boolean
  voteRevision: boolean
  /** Sequence of the feed row a decision came from, when that row is still on screen. */
  sourceOf?: (decision: Decision) => number | undefined
  onShowSource?: (sequence: number) => void
  onEdit: (
    decision: DecisionRevisionRef,
    question: string,
    options: DecisionOptionEdit[],
    accepted: () => void
  ) => void
  onConfirm: (decisions: DecisionRevisionRef[]) => void
  onResolve: (decision: DecisionRevisionRef, chosen: string, rationale: string) => void
}

function revision({ draft }: Decision): DecisionRevisionRef {
  return { decisionId: draft.decisionId, optionRevision: draft.optionRevision }
}

const inputClass =
  'w-full min-w-0 rounded-lg border border-border bg-background px-3 py-2 focus-visible:ring-2 focus-visible:ring-focus/60'

export function GroupDecisionPanel({
  room,
  events,
  writable,
  voteRevision,
  sourceOf,
  onShowSource,
  onEdit,
  onConfirm,
  onResolve,
}: Props) {
  const { t } = useTranslation('groupChat')
  const [editor, setEditor] = useState<{ id: string; revision: number } | null>(null)
  if (!room.decisions.length) return null
  // With automatic adoption the host confirms the list and opens voting itself;
  // the user steers such a room with a correction instead of editing the list.
  const manual = room.policy.autoAdoptDecisions !== true
  const confirming = manual && !room.paused && room.phase === 'listing_decisions'
  const voidsVoting = manual && !room.paused && room.phase === 'voting' && voteRevision
  return (
    <section
      aria-labelledby="group-decision-heading"
      className="space-y-3"
      data-testid="group-chat-decisions"
    >
      <h3 id="group-decision-heading" tabIndex={-1} className="heading-sm">
        {t('decision.heading')}
      </h3>
      <ul className="space-y-3">
        {room.decisions.map(decision => (
          <DecisionCard
            key={decision.draft.decisionId}
            decision={decision}
            room={room}
            reveal={currentDecisionReveal(decision, events)}
            arbiter={
              decision.resolution && resolutionSource(decision.resolution) === 'arbiter'
                ? (decision.resolution.adjudicator ?? decisionArbiter(decision, events) ?? room.author)
                : undefined
            }
            writable={writable}
            editing={
              (confirming && decision.state === 'draft') ||
              (voidsVoting && decision.state === 'voting')
            }
            voidsVoting={voidsVoting}
            editor={editor?.id === decision.draft.decisionId ? editor.revision : null}
            canOpenEditor={!editor}
            onOpenEditor={() =>
              setEditor({ id: decision.draft.decisionId, revision: decision.draft.optionRevision })
            }
            onCloseEditor={() => setEditor(null)}
            source={sourceOf?.(decision)}
            onShowSource={onShowSource}
            onEdit={onEdit}
            onResolve={onResolve}
          />
        ))}
      </ul>
      {confirming && room.decisions.every(decision => decision.state === 'draft') && (
        <Button
          type="button"
          disabled={!writable || !!editor}
          onClick={() => onConfirm(room.decisions.map(revision))}
        >
          {t('decision.confirm')}
        </Button>
      )}
    </section>
  )
}

function DecisionCard({
  decision,
  room,
  reveal,
  arbiter,
  writable,
  editing,
  voidsVoting,
  editor,
  canOpenEditor,
  onOpenEditor,
  onCloseEditor,
  source,
  onShowSource,
  onEdit,
  onResolve,
}: {
  decision: Decision
  room: GroupRoomState
  reveal?: DecisionReveal
  /** Member that settled an arbitrated resolution; falls back to the current author. */
  arbiter?: string
  writable: boolean
  editing: boolean
  voidsVoting: boolean
  editor: number | null
  canOpenEditor: boolean
  onOpenEditor: () => void
  onCloseEditor: () => void
  source?: number
  onShowSource?: (sequence: number) => void
  onEdit: Props['onEdit']
  onResolve: Props['onResolve']
}) {
  const { t } = useTranslation('groupChat')
  const { draft, tally, resolution, state } = decision
  const [choice, setChoice] = useState('')
  const [reason, setReason] = useState('')
  const label = (id: string) =>
    draft.options.find(option => option.optionId === id)?.label ?? t('decision.unknownOption')
  const waiting = room.phase === 'user_resolving' && state === 'tallied' && !resolution
  return (
    <li
      className="space-y-2 rounded-lg border border-border p-3"
      data-decision-id={draft.decisionId}
      data-waiting={waiting || undefined}
    >
      <h4 className="break-words font-medium">{draft.question}</h4>
      <p className="text-text-secondary">
        {t(waiting ? 'decision.waitingForYou' : `decision.state.${state}`)}
      </p>
      {editor === null && (
        <ul className="space-y-1">
          {draft.options.map(option => (
            <li key={option.optionId} className="break-words">
              {option.label}
              {option.detail && <span className="text-text-secondary"> · {option.detail}</span>}
            </li>
          ))}
        </ul>
      )}
      {editing && editor === null && (
        <Button
          type="button"
          variant="outline"
          disabled={!writable || !canOpenEditor}
          onClick={onOpenEditor}
        >
          {t(voidsVoting ? 'decision.editDuringVote' : 'decision.edit')}
        </Button>
      )}
      {editor !== null && (
        <DecisionEditor
          decision={decision}
          originalRevision={editor}
          writable={writable && editing}
          voidsVoting={voidsVoting}
          onClose={onCloseEditor}
          onEdit={onEdit}
        />
      )}
      {(state === 'tallied' || state === 'resolved') && tally && (
        <div className="space-y-1">
          <p>
            {t(tally.suggested ? 'decision.suggested' : 'decision.noWinner', {
              option: tally.suggested ? label(tally.suggested) : '',
            })}
          </p>
          <p className="text-text-secondary">
            {t('decision.counts', {
              valid: tally.validBallots,
              abstained: tally.abstained,
              missing: tally.noResponse,
            })}
          </p>
          <ul className="space-y-1">
            {tally.scores.map(score => (
              <li key={score.optionId}>
                {label(score.optionId)} · {score.score}
              </li>
            ))}
          </ul>
        </div>
      )}
      {!!reveal?.ballots.length && (
        <details className="space-y-2">
          <summary className="cursor-pointer">{t('decision.reasons')}</summary>
          <ul className="space-y-2">
            {reveal.ballots.map(({ ballotRef, ballot }) => (
              <li key={ballotRef} className="break-words">
                <span className="font-medium">
                  {room.members.find(member => member.profile.memberId === ballot.memberId)?.profile
                    .displayName ?? t('unknownMember')}
                </span>
                <p>
                  {ballot.choice.kind === 'ranked'
                    ? ballot.choice.ranking.map(label).join(' → ')
                    : t('decision.abstain')}
                </p>
                {ballot.reason && (
                  <p className="whitespace-pre-wrap text-text-secondary">{ballot.reason}</p>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      {resolution && (
        <>
          <p>{t('decision.resolution', { option: label(resolution.chosen) })}</p>
          {resolutionSource(resolution) === 'tally' ? (
            <p className="text-text-secondary" data-testid="group-chat-decision-adopted">
              {t('decision.source.tally')}
            </p>
          ) : resolutionSource(resolution) === 'arbiter' ? (
            <p className="text-text-secondary" data-testid="group-chat-decision-arbitrated">
              {t('decision.source.arbiter', {
                name:
                  room.members.find(member => member.profile.memberId === arbiter)?.profile
                    .displayName ?? t('unknownMember'),
              })}
            </p>
          ) : (
            <p className="text-text-secondary" data-testid="group-chat-decision-chosen">
              {t('decision.source.user')}
            </p>
          )}
          {resolution.rationale && (
            <p className="whitespace-pre-wrap text-text-secondary">{resolution.rationale}</p>
          )}
        </>
      )}
      {source !== undefined && onShowSource && (
        <Button type="button" variant="link" size="sm" onClick={() => onShowSource(source)}>
          {t('record.showInChat')}
        </Button>
      )}
      {waiting && (
        <form
          className="space-y-2"
          onSubmit={event => {
            event.preventDefault()
            if (writable && choice) onResolve(revision(decision), choice, reason.trim())
          }}
        >
          <label className="block space-y-1">
            <span>{t('decision.choice')}</span>
            <select
              value={choice}
              onChange={event => setChoice(event.target.value)}
              disabled={!writable}
              className={inputClass}
            >
              <option value="">{t('decision.choose')}</option>
              {draft.options.map(option => (
                <option key={option.optionId} value={option.optionId}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1">
            <span>{t('decision.rationale')}</span>
            <textarea
              value={reason}
              onChange={event => setReason(event.target.value)}
              disabled={!writable}
              className={inputClass}
              rows={2}
            />
          </label>
          <Button type="submit" disabled={!writable || !choice}>
            {t('decision.resolve')}
          </Button>
        </form>
      )}
    </li>
  )
}

function DecisionEditor({
  decision,
  originalRevision,
  writable,
  voidsVoting,
  onClose,
  onEdit,
}: {
  decision: Decision
  originalRevision: number
  writable: boolean
  voidsVoting: boolean
  onClose: () => void
  onEdit: Props['onEdit']
}) {
  const { t } = useTranslation('groupChat')
  const [question, setQuestion] = useState(decision.draft.question)
  const [options, setOptions] = useState<DecisionOptionEdit[]>(decision.draft.options)
  const valid = originalRevision === decision.draft.optionRevision
  const submit =
    writable && valid && !!question.trim() && options.every(option => !!option.label.trim())
  const update = (index: number, patch: Partial<DecisionOptionEdit>) =>
    setOptions(current =>
      current.map((option, at) => (at === index ? { ...option, ...patch } : option))
    )
  return (
    <form
      className="space-y-2"
      onSubmit={event => {
        event.preventDefault()
        if (submit)
          onEdit(
            revision(decision),
            question.trim(),
            options.map(option => ({
              ...option,
              label: option.label.trim(),
              detail: option.detail?.trim(),
            })),
            onClose
          )
      }}
    >
      {!valid && <p role="status">{t('roomChanged')}</p>}
      {voidsVoting && <p>{t('decision.voidsVotes')}</p>}
      <label className="block space-y-1">
        <span>{t('decision.question')}</span>
        <input
          value={question}
          onChange={event => setQuestion(event.target.value)}
          className={inputClass}
          disabled={!writable || !valid}
        />
      </label>
      {options.map((option, index) => (
        <fieldset
          key={option.optionId ?? index}
          className="space-y-2"
          disabled={!writable || !valid}
        >
          <legend>{t('decision.option', { number: index + 1 })}</legend>
          <input
            aria-label={t('decision.optionLabel', { number: index + 1 })}
            value={option.label}
            onChange={event => update(index, { label: event.target.value })}
            className={inputClass}
          />
          <input
            aria-label={t('decision.optionDetail', { number: index + 1 })}
            value={option.detail ?? ''}
            onChange={event => update(index, { detail: event.target.value })}
            className={inputClass}
          />
          {options.length > 2 && (
            <Button
              type="button"
              variant="ghost"
              onClick={() => setOptions(items => items.filter((_, at) => at !== index))}
            >
              {t('decision.removeOption', { number: index + 1 })}
            </Button>
          )}
        </fieldset>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={!writable || !valid || options.length >= 64}
          onClick={() => setOptions(items => [...items, { label: '' }])}
        >
          {t('decision.addOption')}
        </Button>
        <Button type="submit" disabled={!submit}>
          {t(voidsVoting ? 'decision.saveAndVoid' : 'decision.save')}
        </Button>
        <Button type="button" variant="ghost" onClick={onClose}>
          {t('close')}
        </Button>
      </div>
    </form>
  )
}
