import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import i18n from '@/i18n'
import type { RuntimeGoal } from '@/types/api'
import { ComposerStatusRegion } from './ComposerStatusRegion'
import { GoalStatusBar } from './GoalStatusBar'

const goal: RuntimeGoal = {
  threadId: 'thread', objective: 'Private objective', mode: 'standard', status: 'active',
  timeUsedSeconds: 2, tokensUsed: 0, tokenBudget: null, createdAt: 1, updatedAt: 2,
  events: [{ kind: 'note', timestamp: 1, summary: 'Internal activity' }],
}

afterEach(() => cleanup())

test('legacy and unknown progress fields do not imply an unlimited allowance or expose raw labels', async () => {
  await i18n.changeLanguage('zh-CN')
  const { rerender } = render(<GoalStatusBar goal={goal} readOnly />)
  expect(screen.queryByTestId('goal-status-progress')).toBeNull()
  rerender(<GoalStatusBar goal={{
    ...goal, lastProgressKind: 'private data', lastContinuationReason: 'constructor',
    autoContinuationLimit: -1, stallCount: 4, continuationCount: NaN,
  }} readOnly />)
  expect(screen.queryByTestId('goal-status-progress')).toBeNull()
  rerender(<GoalStatusBar goal={{
    ...goal, lastProgressKind: 'waiting', lastContinuationReason: 'background',
    continuationCount: 9, autoContinuationLimit: 2, stallCount: 0,
  }} readOnly />)
  expect(screen.getByTestId('goal-status-progress').textContent).toBe(
    '后台续跑 · 上一轮在等待 · 累计续跑 9 次 · 每个进程最多续跑 2 次'
  )
})

test('a progress update preserves the manual fold and keeps the active reason separate from the objective', async () => {
  await i18n.changeLanguage('en')
  const view = (value: RuntimeGoal) => (
    <ComposerStatusRegion>
      <GoalStatusBar goal={value} presentation="embedded" continuing />
    </ComposerStatusRegion>
  )
  const { rerender } = render(view({
    ...goal, lastProgressKind: 'progress', lastContinuationReason: 'resume', autoContinuationLimit: 0,
  }))
  expect(screen.getByTestId('goal-status-progress').textContent).toBe(
    'Resumed manually · Last turn made progress · Auto-continuation off'
  )
  const trigger = screen.getByTestId('composer-status-trigger-goal')
  fireEvent.click(trigger)
  rerender(view({
    ...goal, lastProgressKind: 'noProgress', lastContinuationReason: 'stalled', stallCount: 2,
    continuationCount: 8, autoContinuationLimit: null,
  }))
  expect(trigger).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(trigger)
  expect(screen.getByTestId('goal-status-progress').textContent).toBe(
    'Continued after a stall · 2 automatic turns without progress · Continued 8× in total · No fixed continuation limit'
  )
})
