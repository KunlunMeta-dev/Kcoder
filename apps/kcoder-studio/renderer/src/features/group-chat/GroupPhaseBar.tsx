import { forwardRef } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import type { GroupPhase } from '../../../../shared/generated/contracts'

/** The steps a room walks through, in order. Closing sits outside the line. */
const GROUP_PHASE_STEPS: readonly GroupPhase[] = [
  'configuring',
  'proposing',
  'reviewing',
  'discussing',
  'listing_decisions',
  'voting',
  'user_resolving',
  'drafting',
  'auditing',
  'awaiting_final',
  'finalized',
]

/**
 * The room's flow as one line at the top: done steps are muted, the current one is
 * highlighted, later ones are faint. A closed room shows only its state.
 * The current label takes focus when a command moves the room.
 */
export const GroupPhaseBar = forwardRef<HTMLParagraphElement, { phase: GroupPhase; first?: ReadonlyMap<GroupPhase, number>; onJump?: (sequence: number) => void }>(
  function GroupPhaseBar({ phase, first, onJump }, current) {
    const { t } = useTranslation('groupChat')
    const index = GROUP_PHASE_STEPS.indexOf(phase)
    if (index < 0) {
      return (
        <p ref={current} tabIndex={-1} className="font-medium" data-testid="group-chat-phase">
          {t(`phase.${phase}`)}
        </p>
      )
    }
    return (
      <ol
        aria-label={t('phaseBar')}
        data-testid="group-chat-phase"
        className="group-chat-phase-line flex flex-wrap items-center text-xs"
      >
        {GROUP_PHASE_STEPS.map((step, position) => (
          <li
            key={step}
            aria-current={position === index ? 'step' : undefined}
            className="flex items-center"
            title={t(`phase.${step}`)}
          >
            {first?.has(step) && onJump ? (
              <button type="button" aria-current={position === index ? 'step' : undefined}
                className={position === index ? 'border-b border-text-primary font-semibold text-text-primary' : 'text-text-secondary hover:underline'}
                onClick={() => onJump(first.get(step)!)}>
                {t(`phaseStep.${step}`)}
              </button>
            ) : position === index ? (
              <p
                ref={current}
                tabIndex={-1}
                className="border-b border-text-primary font-medium text-text-primary"
              >
                {t(`phaseStep.${step}`)}
              </p>
            ) : (
              <span className={position < index ? 'text-text-secondary' : 'text-text-muted'}>
                {t(`phaseStep.${step}`)}
              </span>
            )}
          </li>
        ))}
      </ol>
    )
  }
)
