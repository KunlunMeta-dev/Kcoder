import type { ThreadGoal } from './generated/contracts'

export type GoalProgress = Pick<ThreadGoal,
  'lastContinuationReason' | 'lastProgressKind' | 'stallCount' | 'continuationCount' | 'autoContinuationLimit'
>

const reasonLabels = new Map([
  ['continue', 'goal_continue_unfinished'],
  ['resume', 'goal_continue_resumed'],
  ['background', 'goal_continue_background'],
  ['recovery', 'goal_continue_recovery'],
  ['stalled', 'goal_continue_stalled'],
])

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Use only known public categories. A missing limit is distinct from an explicit null. */
export function formatGoalProgress(
  goal: GoalProgress,
  translate: (key: string, params?: { n: number }) => string,
): string {
  const parts: string[] = []
  const reason = reasonLabels.get(goal.lastContinuationReason ?? '')
  if (reason) parts.push(translate(reason))
  const { lastProgressKind, stallCount, continuationCount, autoContinuationLimit } = goal
  if (lastProgressKind === 'progress') parts.push(translate('goal_last_progress'))
  if (lastProgressKind === 'waiting') parts.push(translate('goal_last_waiting'))
  if (lastProgressKind === 'noProgress') {
    if (stallCount === 1) parts.push(translate('goal_no_progress_once'))
    else if (isCount(stallCount) && stallCount > 1) {
      parts.push(translate('goal_no_progress_streak', { n: stallCount }))
    } else parts.push(translate('goal_last_no_progress'))
  }
  // The lifetime count and the per-process limit must never form a usage fraction.
  if (isCount(continuationCount)) parts.push(translate('goal_continuation_total', { n: continuationCount }))
  if (autoContinuationLimit === null) parts.push(translate('goal_continuation_unlimited'))
  else if (autoContinuationLimit === 0) parts.push(translate('goal_continuation_disabled'))
  else if (isCount(autoContinuationLimit)) {
    parts.push(translate('goal_continuation_limit', { n: autoContinuationLimit }))
  }
  return parts.join(' · ')
}
