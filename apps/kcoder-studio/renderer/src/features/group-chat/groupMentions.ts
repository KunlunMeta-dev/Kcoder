import { createContext } from 'react'
import type { GroupRoomState } from '../../../../shared/generated/contracts'

export type MentionChannel = 'meeting' | 'consult'
export type Insert = (name: string, memberId?: string, redirect?: boolean) => void
export const AvatarMentions = createContext<Map<MentionChannel, Insert> | null>(null)

export type Members = GroupRoomState['members']
export function mentionName(profile: Members[number]['profile'], members: Members) {
  return members.some(m => m.profile.memberId !== profile.memberId && m.profile.displayName === profile.displayName)
    ? `${profile.displayName}〔${profile.alias}〕` : profile.displayName
}

export function mentionedMembers(text: string, members: Members) {
  if (/@(?:所有人|全体成员|everyone)(?=$|[\s,，:：。！？!?])/iu.test(text))
    return members.filter(m => m.status.state === 'online').map(m => m.profile.memberId)
  return members
    .filter(
      ({ profile, status }) =>
        status.state === 'online' &&
        text
          .split('@')
          .slice(1)
          .some(part => {
            const qualified = mentionName(profile, members)
            const name = part.startsWith(qualified) ? qualified : profile.displayName
            return part.startsWith(name) && /^(?:$|[\s,，:：。！？!?])/u.test(part.slice(name.length))
          })
    )
    .map(({ profile }) => profile.memberId)
}
