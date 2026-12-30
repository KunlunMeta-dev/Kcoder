import { AtSign, MessageCircleQuestion, CornerUpRight } from 'lucide-react'
import { useContext, useState, type ReactNode } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { ActionMenu, type MenuPosition } from '@/components/common/ActionMenu'

import { AvatarMentions, type Insert, type MentionChannel } from './groupMentions'

export function GroupMentionScope({ children }: { children: ReactNode }) {
  const [composers] = useState(() => new Map<MentionChannel, Insert>())
  return <AvatarMentions.Provider value={composers}>{children}</AvatarMentions.Provider>
}

export function GroupAvatarMention({ name, memberId, channel, children, onConsult, body, steer = false }: { name: string; memberId?: string; channel: MentionChannel; children: ReactNode; body?: ReactNode; steer?: boolean; onConsult?: () => void }) {
  const { t } = useTranslation('groupChat')
  const composers = useContext(AvatarMentions)
  const [position, setPosition] = useState<MenuPosition | null>(null)
  return <div className={body ? 'contents' : 'shrink-0 self-start'}
    onContextMenu={event => { event.preventDefault(); event.stopPropagation(); setPosition({left:event.clientX, top:event.clientY}) }}>
    <button type="button" aria-label={t('consult.avatarActions', {name})} aria-haspopup="menu"
      onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); setPosition({left:rect.left, top:rect.bottom}) }}
      onContextMenu={event => { event.preventDefault(); event.stopPropagation(); setPosition({left:event.clientX, top:event.clientY}) }}>
      {children}
    </button>
    {body}
    {position && <ActionMenu ariaLabel={'@' + name} testId="group-avatar-menu" triggerClassName="hidden"
      contextMenuPosition={position} onContextMenuClose={() => setPosition(null)}
      items={[{label:'@' + name, icon:AtSign, testId:'group-avatar-mention', disabled:!composers?.has(channel),
        onSelect:() => { setPosition(null); composers?.get(channel)?.(name, memberId) }},
        ...(steer ? [{label:t('work.adjust', {name}), icon:CornerUpRight, testId:'group-avatar-steer', disabled:!composers?.has(channel),
          onSelect:() => { setPosition(null); composers?.get(channel)?.(name, memberId, true) }}] : []),
        ...(onConsult ? [{ label: t('consult.askMember', { name }), icon: MessageCircleQuestion, testId: 'group-avatar-consult',
          onSelect: () => { setPosition(null); onConsult() } }] : [])]} />}
  </div>
}
