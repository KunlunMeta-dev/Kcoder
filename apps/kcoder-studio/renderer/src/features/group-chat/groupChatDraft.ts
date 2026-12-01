import type { GroupChatDraft, GroupChatMemberDraft } from '../../../../shared/generated/contracts'

/** Deliberating members only; the recorder is chosen separately. */
export const MAX_DELIBERATING_MEMBERS = 5
export const DEFAULT_WORK_MODE = 'kcoder' as const

export type ModelRef = { provider: string; model: string }

/**
 * Appends the recorder after the deliberating members and names the arbiter as
 * the author. The recorder only keeps summaries and minutes and answers the
 * user's questions; the arbiter is always a deliberating member, so an index
 * outside the deliberating range falls back to the first member and can never
 * select the recorder.
 */
export function withRecorder(
  members: GroupChatMemberDraft[],
  recorder: ModelRef,
  displayName: string,
  arbiter = 0
): Pick<GroupChatDraft, 'members' | 'author'> {
  return {
    members: [
      ...members,
      {
        displayName,
        workMode: DEFAULT_WORK_MODE,
        provider: recorder.provider,
        model: recorder.model,
        role: 'recorder',
      },
    ],
    author: Number.isSafeInteger(arbiter) && arbiter >= 0 && arbiter < members.length ? arbiter : 0,
  }
}

export type GroupTemplateId = 'standard' | 'review'

/**
 * Ready-made rooms: one entry per deliberating member (its optional role) and whether a
 * recorder keeps summaries and minutes. The first member hosts unless the user picks
 * another.
 */
export const GROUP_TEMPLATES: Record<
  GroupTemplateId,
  { roles: readonly (GroupChatMemberDraft['role'] | undefined)[]; recorder: boolean }
> = {
  standard: { roles: [undefined, undefined, undefined], recorder: true },
  review: { roles: [undefined, undefined, 'devils_advocate'], recorder: true },
}

/**
 * Display names must be unique in a room. A member without a typed name takes its
 * model's label; repeated names get a number, so three members on one model become
 * "Model", "Model 2" and "Model 3".
 */
export function memberDisplayNames(
  rows: readonly { named: boolean; displayName: string; fallback: string }[]
): string[] {
  const used = new Set<string>()
  return rows.map(row => {
    const base = (row.named ? row.displayName : row.fallback).trim()
    if (!base) return ''
    let name = base
    for (let suffix = 2; used.has(name); suffix++) name = `${base} ${suffix}`
    used.add(name)
    return name
  })
}

/** The first non-empty line names the topic; anything after it is background. */
export function splitTopic(text: string): { topic: string; background: string } {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const first = lines.findIndex(line => line.trim())
  if (first < 0) return { topic: '', background: '' }
  return {
    topic: lines[first].trim(),
    background: lines
      .slice(first + 1)
      .join('\n')
      .trim(),
  }
}
