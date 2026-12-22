import { render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import i18n from '@/i18n'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { GroupChatControlResult, GroupRoomState } from '../../../../shared/generated/contracts'
import { GroupPlanPanel } from './GroupPlanPanel'

const control = fixtures.GroupChatControlResult[0].value as unknown as GroupChatControlResult
const plan = {
  version: 1,
  sha256: 'a'.repeat(64),
  markdown: '# Recovery\nRestore the checkpoint.',
  audits: [],
  editedByUserAfterAudit: false,
}
const room = (extra: Partial<NonNullable<GroupRoomState['plan']>> = {}): GroupRoomState => ({
  ...control.room,
  phase: 'awaiting_final',
  plan: { ...plan, ...extra },
})

describe('group plan panel', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
  })
  afterEach(async () => {
    await i18n.changeLanguage('zh-CN')
  })

  it('leads with the conclusion and lists each action with its verification', () => {
    render(
      <GroupPlanPanel
        room={room({
          conclusion: 'Restore from the checkpoint.',
          actions: [
            { step: 'Restore the checkpoint', verification: 'The health check passes' },
            { step: 'Replay the queue', verification: 'No message is lost' },
          ],
        })}
        baselineChanged={false}
        writable
        onFinalize={() => undefined}
      />
    )
    expect(screen.getByTestId('group-chat-plan-conclusion')).toHaveTextContent(
      'Restore from the checkpoint.'
    )
    const actions = within(screen.getByRole('list', { name: 'Actions' })).getAllByRole('listitem')
    expect(actions.map(item => item.textContent)).toEqual([
      'Restore the checkpointVerify: The health check passes',
      'Replay the queueVerify: No message is lost',
    ])
  })

  it('shows an older plan without a conclusion as text only', () => {
    render(
      <GroupPlanPanel room={room()} baselineChanged={false} writable onFinalize={() => undefined} />
    )
    expect(screen.queryByTestId('group-chat-plan-conclusion')).toBeNull()
    expect(screen.queryByRole('list', { name: 'Actions' })).toBeNull()
    expect(screen.getByText(/Restore the checkpoint\./)).toBeInTheDocument()
  })

  it('exposes a rejected audit before the long plan it refers to', () => {
    const issue = 'The evidence at the cited lines does not support the recovery condition.'
    render(<GroupPlanPanel room={room({ audits: [{
      callId: 'audit-1', memberId: 'reviewer', report: {
        planVersion: plan.version, planSha256: plan.sha256, faithful: false, issues: [{ problem: issue }],
      },
    }] })} baselineChanged={false} writable onFinalize={() => undefined} />)
    const reason = screen.getByText(issue)
    expect(reason).toBeVisible()
    expect(reason.closest('details')).toHaveAttribute('open')
    expect(reason.compareDocumentPosition(screen.getByText(/Restore the checkpoint\./)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})
