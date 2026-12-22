import { render, screen, cleanup } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { RuntimeTaskActivityBadge } from './RuntimeTaskActivityBadge'
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
afterEach(cleanup)
test.each([
  ['running', 'loader-circle'],
  ['background', 'layers'],
  ['waiting_approval', 'shield-ellipsis'],
  ['waiting_answer', 'message-circle-question-mark'],
  ['aggregating', 'combine'],
  ['unknown', 'circle-question-mark'],
] as const)('exposes distinct %s activity text and icon semantics', (activity, icon) => {
  render(<RuntimeTaskActivityBadge taskId="test" activity={activity} running />)
  const badge = screen.getByTestId('runtime-task-activity-test')
  expect(badge).toHaveAttribute('data-activity', activity)
  expect(badge).toHaveTextContent(`workbench.runtime_activity.${activity}`)
  expect(badge).toHaveAttribute('title', `workbench.runtime_activity.${activity}`)
  expect(badge.querySelector('svg')).toHaveClass(`lucide-${icon}`)
  expect(badge.querySelector('.animate-spin') !== null).toBe(activity === 'running')
})
test.each([
  ['failed', 'circle-x'],
  ['interrupted', 'circle-stop'],
] as const)('recent %s has its own historical marker', (kind, icon) => {
  render(
    <RuntimeTaskActivityBadge
      taskId="test"
      running={false}
      activity="idle"
      summary={{
        mainTurn: 'idle',
        pendingApprovals: 0,
        pendingQuestions: 0,
        activeJobs: 0,
        tasksPending: 0,
        tasksRunning: 0,
        pendingFollowups: 0,
        pendingGoals: 0,
        recentError: {
          turnId: 'turn-1',
          kind,
          source: 'provider',
          category: 'network',
          atMs: 1,
        },
      }}
    />
  )
  const badge = screen.getByTestId('runtime-task-recent-error-test')
  expect(badge).toHaveTextContent(`workbench.runtime_activity.recent_${kind}`)
  expect(badge.querySelector('svg')).toHaveClass(`lucide-${icon}`)
  expect(screen.queryByTestId('runtime-task-activity-test')).not.toBeInTheDocument()
})

test('unknown execution remains visibly unknown even without an active local turn', () => {
  render(<RuntimeTaskActivityBadge taskId="unknown" running={false} activity="unknown" />)
  expect(screen.getByTestId('runtime-task-activity-unknown')).toHaveTextContent(
    'workbench.runtime_activity.unknown'
  )
})
