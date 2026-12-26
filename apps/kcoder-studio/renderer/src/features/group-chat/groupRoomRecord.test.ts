import { describe, expect, it } from 'vitest'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { Decision, GroupRoomState, PublicGroupEvent } from '../../../../shared/generated/contracts'
import { conversationExcerpt, type ExcerptLabels } from './conversationExcerpt'
import {
  correctionCharter,
  correctionSources,
  pendingUserDecisions,
} from './groupRoomRecord'

const room = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState

function decision(id: string, extra: Partial<Decision> = {}): Decision {
  return {
    draft: {
      decisionId: id,
      optionRevision: 1,
      question: `Question ${id}`,
      options: [
        { optionId: 'a', label: 'A', detail: '' },
        { optionId: 'b', label: 'B', detail: '' },
      ],
    },
    state: 'tallied',
    ...extra,
  }
}

describe('group room record', () => {
  it('resends the charter with existing corrections as an unchanged prefix', () => {
    const corrected: GroupRoomState = {
      ...room,
      charter: {
        topic: 'Topic',
        goal: 'Goal',
        background: 'Background',
        attachments: [{ path: 'docs/a.md', contentSha256: 'a'.repeat(64) }],
        corrections: ['First', 'Second'],
      },
    }
    expect(correctionCharter(corrected, 'Third')).toEqual({
      topic: 'Topic',
      goal: 'Goal',
      background: 'Background',
      attachments: ['docs/a.md'],
      corrections: ['First', 'Second', 'Third'],
    })
    expect(correctionCharter({ ...corrected, charter: { ...corrected.charter, corrections: undefined } }, 'Only').corrections).toEqual(['Only'])
  })

  it('lists only unresolved tallied decisions while the room waits for the user', () => {
    const decisions = [
      decision('tie'),
      decision('adopted', {
        state: 'resolved',
        resolution: {
          decisionId: 'adopted',
          optionRevision: 1,
          chosen: 'a',
          overrodeTally: false,
          source: 'tally',
        },
      }),
    ]
    expect(
      pendingUserDecisions({ ...room, phase: 'user_resolving', decisions }).map(
        item => item.draft.decisionId
      )
    ).toEqual(['tie'])
    expect(pendingUserDecisions({ ...room, phase: 'drafting', decisions })).toEqual([])
  })

  it('maps each correction to the charter update that introduced it', () => {
    const charter = { ...room.charter, corrections: [] as string[] }
    const update = (sequence: number, corrections: string[]): PublicGroupEvent => ({
      schemaVersion: 1,
      sequence,
      atMs: sequence,
      kind: 'CharterUpdated',
      payload: { from: 'voting', revised: { revision: sequence, charter: { ...charter, corrections } } },
    })
    const created = {
      schemaVersion: 1,
      sequence: 1,
      atMs: 1,
      kind: 'RoomCreated',
      payload: { charter },
    } as unknown as PublicGroupEvent
    expect(correctionSources([created, update(4, ['a']), update(9, ['a', 'b'])])).toEqual([4, 9])
    // Without the starting charter the first visible update cannot be attributed.
    expect(correctionSources([update(9, ['a', 'b'])])).toEqual([])
  })
})

describe('conversation excerpt', () => {
  const labels: ExcerptLabels = {
    user: 'User',
    assistant: 'Assistant',
    omitted: count => `[${count} omitted]`,
    truncated: '[truncated]',
    earlierNotLoaded: '[earlier not loaded]',
  }

  it('keeps raw user and settled assistant text verbatim', () => {
    expect(
      conversationExcerpt(
        [
          { role: 'user', content: 'Build X' },
          { role: 'assistant', content: 'Working', status: 'streaming' },
          { role: 'assistant', content: 'Done X', status: 'done' },
          { role: 'system', content: 'hidden' },
        ],
        labels
      )
    ).toBe('User:\nBuild X\n\nAssistant:\nDone X')
  })

  it('always keeps the first request, fills from the newest and marks the gap', () => {
    const messages = Array.from({ length: 40 }, (_, index) => ({
      role: index % 2 ? ('assistant' as const) : ('user' as const),
      status: 'done',
      content: `${index === 0 ? 'ORIGINAL GOAL ' : ''}message ${index} ${'x'.repeat(400)}`,
    }))
    const excerpt = conversationExcerpt(messages, labels, { hasMoreBefore: true, limit: 3000 })
    expect(excerpt.length).toBeLessThanOrEqual(3000)
    expect(excerpt.startsWith('[earlier not loaded]\n\nUser:\nORIGINAL GOAL message 0')).toBe(true)
    expect(excerpt).toMatch(/\[\d+ omitted\]/)
    expect(excerpt).toContain('message 39')
    expect(excerpt).not.toContain('message 20 ')
  })

  it('clips an oversized first request with an explicit marker', () => {
    const excerpt = conversationExcerpt([{ role: 'user', content: 'y'.repeat(50_000) }], labels)
    expect(excerpt.length).toBeLessThanOrEqual(4000)
    expect(excerpt.endsWith('[truncated]')).toBe(true)
  })
})
