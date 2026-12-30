import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import { createRandomUuid } from '@/lib/random-id'
import { createGatewayGroupChat } from '@/kcoder/gatewayGroupChat'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomState } from '../../../../shared/generated/contracts'
import { GroupUserQuestionCard } from './GroupUserQuestionCard'

export function GroupQuestionDialog({client, room, sequence, text, writable, refresh, opening = false}: {
  opening?: boolean
  client: GatewayClient; room: GroupRoomState; sequence:number; text:string; writable:boolean; refresh:() => void
}) {
  const {t} = useTranslation('groupChat')
  // Mid-meeting questions stay available without taking focus from chat or a detail view.
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const [error, setError] = useState('')
  const attempt = useRef<{text:string; id:string} | null>(null)
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => { active.current?.abort(); active.current = null }, [client])

  async function respond(reply:string | null) {
    if (!writable || sent || active.current) return false
    const content = reply?.trim()
    if (reply !== null && (!content || [...content].length > 4000)) {
      setError('charterTooLarge')
      return false
    }
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setError('')
    try {
      const api = createGatewayGroupChat(client)
      const location = {roomId:room.roomId, expectedSequence:room.lastSequence}
      if (opening) {
        const clarification = t('scope.confirmed', {question:text,answer:content ?? t('skipQuestion')})
        await api.send({...location, clientMessageId:'chair-reply-' + sequence, content:clarification, mentions:[], interrupt:false}, controller.signal)
      } else if (content) {
        if (attempt.current?.text !== content) attempt.current = {text:content, id:createRandomUuid()}
        await api.send({...location, clientMessageId:attempt.current.id, content, mentions:[], interrupt:false}, controller.signal)
      } else {
        await api.skipQuestion({...location, messageSequence:sequence}, controller.signal)
      }
      if (active.current === controller) setSent(true)
      return true
    } catch {
      if (active.current === controller) setError('commandUnconfirmed')
      return false
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false); refresh() }
    }
  }
  if (sent) return null
  if (opening) return <div className="mx-4 rounded-xl border border-border bg-background p-3">
    <GroupUserQuestionCard id={room.roomId + '-' + sequence} text={text} disabled={busy || !writable}
      onReply={respond} onSkip={() => void respond(null)} />
    {error && <p role="alert">{t(error)}</p>}
  </div>
  return <>
    {!open && <Button type="button" size="sm" onClick={() => setOpen(true)}>{t('scope.respond')}</Button>}
    <ModalDialog title={t('hostQuestion')} closeLabel={t('scope.later')} testId="group-chair-question"
      pending={busy} hidden={!open} onClose={() => { if (!busy) setOpen(false) }}>
      <GroupUserQuestionCard id={room.roomId + '-' + sequence} text={text} disabled={busy || !writable}
        onReply={respond} onSkip={() => void respond(null)} />
      {error && <p role="alert">{t(error)}</p>}
    </ModalDialog>
  </>
}
