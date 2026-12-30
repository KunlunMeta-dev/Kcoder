import { useEffect, useRef } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { desktopHost, type DesktopGroupAttention } from '@/kcoder/desktopHost'
import { getAppPreferences } from '@/host/appPreferences'
import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import type { GroupRoomState } from '../../../../shared/generated/contracts'
import { decisionsWaitingForUser } from './groupRoomRecord'

function actionForRoom(room: GroupRoomState | null): DesktopGroupAttention | undefined {
  if (!room || room.paused) return undefined
  // With automatic adoption the host confirms the list; nothing waits for the user there.
  if (
    room.policy.autoAdoptDecisions !== true &&
    room.phase === 'listing_decisions' &&
    room.decisions.some(item => item.state === 'draft')
  )
    return 'confirm'
  if (decisionsWaitingForUser(room).length) return 'resolve'
  if (room.phase === 'awaiting_final' && room.plan &&
      room.plan.audits.length > 0 && room.plan.audits.every(audit => audit.report.faithful)) return 'finalize'
  return undefined
}

export function GroupAttentionBanner({
  snapshot,
  ready,
  isCurrent,
}: {
  snapshot: GroupRoomFeedSnapshot
  ready: boolean
  isCurrent: () => boolean
}) {
  const { t, i18n } = useTranslation('groupChat')
  const action = snapshot.readOnly ? undefined : actionForRoom(snapshot.room)
  const generation = snapshot.room?.phaseGeneration
  const language = i18n.resolvedLanguage?.startsWith('en') ? 'en' : 'zh-CN'
  const last = useRef<{ generation: number; action?: DesktopGroupAttention } | null>(null)
  const announced = useRef<{ generation: number; action: DesktopGroupAttention } | null>(null)
  const synced = ready && !snapshot.readOnly && snapshot.cursor === snapshot.observedThrough

  useEffect(() => {
    if (!synced || generation === undefined || !isCurrent()) return
    const previous = last.current
    last.current = { generation, action }
    if (!action || !previous || (previous.generation === generation && previous.action === action))
      return
    if (announced.current?.generation === generation && announced.current.action === action) return
    const notify = desktopHost()?.notifyGroupAttention
    if (!notify) return

    let active = true
    const announcement = { generation, action }
    announced.current = announcement
    void getAppPreferences()
      .then(preferences => {
        if (
          active &&
          preferences.taskCompletionNotificationsEnabled &&
          isCurrent() &&
          announced.current === announcement &&
          last.current?.generation === generation &&
          last.current.action === action
        )
          return notify(action, language)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [synced, generation, action, language, isCurrent])

  return action ? (
    <p role="status" className="sr-only">
      {t(`attention.${action}`)}
    </p>
  ) : null
}
