import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { GroupRoomState } from '../../../../shared/generated/contracts'
import { GroupMemberAvatar } from './GroupMemberBadge'

export function GroupMemberList({
  room,
  writable,
  onRemove,
  onRestore,
  onSetAuthor,
  onOpenProcess,
}: {
  room: GroupRoomState
  writable: boolean
  onRemove: (memberId: string) => void
  onRestore: (memberId: string) => void
  onSetAuthor?: (memberId: string) => void
  onOpenProcess?: (memberId: string) => void
}) {
  const { t } = useTranslation('groupChat')
  const [remove, setRemove] = useState<string | null>(null)
  return (
    <section aria-label={t('members')} className="space-y-2">
      <h3 className="heading-sm">{t('members')}</h3>
      <ul className="grid grid-cols-1 gap-1">
        {room.members.map((member, index) => {
          const { memberId, displayName, modelSelection } = member.profile
          const queued = room.floor.queued.findIndex(bid => bid.memberId === memberId)
          let status = t(`memberStatus.${member.status.state}`)
          if (member.status.state === 'offline') status = t(`offline.${member.status.reason}`)
          else if (room.floor.holder?.memberId === memberId) status = t('memberStatus.speaking')
          else if (queued >= 0) {
            status = t('memberStatus.queued', {
              position: queued + 1,
              tag: t(`bidTag.${room.floor.queued[queued].tag}`),
            })
          } else if (room.floor.awaiting.includes(memberId)) status = t('memberStatus.thinking')
          else if (room.floor.passed.includes(memberId)) status = t('memberStatus.passed')
          const recorder = member.profile.role === 'recorder'
          // The author is the arbiter and must deliberate; the host refuses a handoff to the recorder.
          const canBecomeAuthor =
            !recorder && member.status.state === 'online' && room.author !== memberId
          return (
            <li key={memberId} data-member-color={index % 8} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 border-b border-border px-1 py-2">
              <div className="flex min-w-0 items-center gap-2">
                <GroupMemberAvatar name={displayName} className="size-7" />
                <div className="min-w-0">
                  <p className="group-chat-member-name truncate font-medium">{displayName}</p>
                  <p className="truncate text-text-secondary" title={modelSelection.model}>
                    {modelSelection.model}
                  </p>
                  <p className="text-text-secondary">
                    {status} · {t('speaks', { count: member.speakCount })}
                    {recorder
                      ? ` · ${t('recorder')}`
                      : room.author === memberId && ` · ${t('currentGroupAuthor')}`}
                  </p>
                </div>
              </div><div className="flex max-w-full flex-wrap justify-end gap-1">
              {onOpenProcess && <Button aria-label={t('process.memberTitle', { name: displayName })}
                type="button" size="sm" variant="ghost" onClick={() => onOpenProcess(memberId)}
                data-testid={`group-member-process-${memberId}`}>{t('process.title')}</Button>}
              {canBecomeAuthor && onSetAuthor && (
                <Button aria-label={t('setGroupAuthorNamed', { name: displayName })}
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => onSetAuthor(memberId)}
                >
                  {t('memberShortAuthor')}
                </Button>
              )}
              {member.status.state === 'offline' && writable && (
                <Button aria-label={t('restoreMemberNamed', { name: displayName })}
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => onRestore(memberId)}
                >
                  {t('memberShortRestore')}
                </Button>
              )}
              {member.status.state !== 'removed' && writable && remove !== memberId && (
                <Button aria-label={t('removeMemberNamed', { name: displayName })} type="button" size="sm" variant="ghost" onClick={() => setRemove(memberId)}>
                  {t('memberShortRemove')}
                </Button>
              )}
              {member.status.state !== 'removed' && remove === memberId && (
                <div className="space-y-2">
                  <p role="alert">{t('confirmRemoveMember', { name: displayName })}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      disabled={!writable}
                      onClick={() => {
                        setRemove(null)
                        onRemove(memberId)
                      }}
                    >
                      {t('removeConfirmed')}
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setRemove(null)}>
                      {t('close')}
                    </Button>
                  </div>
                </div>
              )}
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
