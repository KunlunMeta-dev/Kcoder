import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import { createGatewayGroupChat } from '@/kcoder/gatewayGroupChat'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import { focusGroupControl } from './groupControlFocus'
import { groupModelErrorKey } from './groupModelError'
import type {
  GroupChatCharterUpdateParams,
  GroupRoomState,
} from '../../../../shared/generated/contracts'

const field =
  'w-full min-w-0 rounded-lg border border-border bg-background px-3 py-2 text-base text-text-primary focus-visible:ring-2 focus-visible:ring-focus/60 max-md:min-h-11'

export function GroupCharterEditor({
  client,
  room,
  writable,
  refresh,
}: {
  client: GatewayClient
  room: GroupRoomState
  writable: boolean
  refresh: () => void
}) {
  const { t } = useTranslation('groupChat')
  const [editor, setEditor] = useState<{ client: GatewayClient; revision: number } | null>(null)
  const [topic, setTopic] = useState('')
  const [goal, setGoal] = useState('')
  const [background, setBackground] = useState('')
  const [attachments, setAttachments] = useState('')
  const [pending, setPending] = useState<GatewayClient | null>(null)
  const [attempt, setAttempt] = useState<GroupChatCharterUpdateParams | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const operation = useRef<AbortController | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const returnFocus = useRef(false)
  const active = editor?.client === client && editor.revision === room.charterRevision
  const busy = active && pending === client

  useEffect(
    () => () => {
      operation.current?.abort()
      operation.current = null
    },
    [client, room.charterRevision]
  )

  useEffect(() => {
    if (active || !writable || !returnFocus.current) return
    returnFocus.current = false
    if (document.activeElement === document.body || document.activeElement === trigger.current)
      focusGroupControl(trigger.current)
  }, [active, writable])

  function open() {
    returnFocus.current = true
    setTopic(room.charter.topic)
    setGoal(room.charter.goal)
    setBackground(room.charter.background)
    setAttachments(room.charter.attachments.map(item => item.path).join('\n'))
    setPending(null)
    setAttempt(null)
    setFailure(null)
    setEditor({ client, revision: room.charterRevision })
  }

  async function submit() {
    if (!active || !writable || operation.current || !topic.trim()) return
    const controller = new AbortController()
    const original = attempt ?? {
      roomId: room.roomId,
      expectedSequence: room.lastSequence,
      charter: {
        topic: topic.trim(),
        goal: goal.trim(),
        background: background.trim(),
        attachments: attachments
          .split('\n')
          .map(path => path.trim())
          .filter(Boolean),
        // The host requires existing corrections to be repeated unchanged.
        ...(room.charter.corrections?.length ? { corrections: room.charter.corrections } : {}),
      },
    }
    operation.current = controller
    setPending(client)
    setAttempt(original)
    setFailure(null)
    try {
      const group = createGatewayGroupChat(client)
      if (attempt) {
        await group.updateCharter(original, controller.signal)
      } else {
        await group.withCurrentCharter(room, location => {
          const params = { ...original, ...location }
          setAttempt(params)
          return group.updateCharter(params, controller.signal)
        }, controller.signal)
      }
      if (operation.current === controller) {
        setEditor(null)
        setAttempt(null)
      }
    } catch (error) {
      if (operation.current !== controller) return
      const label = error instanceof Error ? error.message : ''
      const known: Record<string, string> = {
        GROUP_CHAT_STALE: 'roomChanged',
        GROUP_CHAT_CHARTER_TOO_LARGE: 'charterTooLarge',
        GROUP_CHAT_ATTACHMENT_UNAVAILABLE: 'charterAttachmentDenied',
        GROUP_CHAT_INVALID_COMMAND: 'commandRejected',
        GROUP_CHAT_INVALID_STATE: 'commandRejected',
      }
      const rejection = groupModelErrorKey(error) ?? known[label]
      if (rejection) setAttempt(null)
      setFailure(rejection ?? 'commandUnconfirmed')
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setPending(null)
        refresh()
      }
    }
  }

  return (
    <>
      <Button ref={trigger} type="button" variant="outline" disabled={!writable} onClick={open}>
        {t('editCharter')}
      </Button>
      {active && (
        <ModalDialog
          title={t('editCharter')}
          testId="group-chat-charter-editor"
          pending={busy}
          onClose={() => setEditor(null)}
          closeLabel={t('close')}
        >
          <form
            className="mt-4 space-y-3"
            onSubmit={event => {
              event.preventDefault()
              void submit()
            }}
          >
            <p className="text-text-secondary">{t('charterUpdateExplanation')}</p>
            <fieldset className="space-y-3" disabled={!writable || busy || !!attempt}>
              <label className="block space-y-1">
                <span>{t('topic')}</span>
                <input
                  className={field}
                  value={topic}
                  onChange={event => setTopic(event.target.value)}
                />
              </label>
              <label className="block space-y-1">
                <span>{t('goal')}</span>
                <textarea
                  className={field}
                  value={goal}
                  onChange={event => setGoal(event.target.value)}
                  rows={2}
                />
              </label>
              <label className="block space-y-1">
                <span>{t('background')}</span>
                <textarea
                  className={field}
                  value={background}
                  onChange={event => setBackground(event.target.value)}
                  rows={3}
                />
              </label>
              <label className="block space-y-1">
                <span>{t('attachments')}</span>
                <textarea
                  className={field}
                  value={attachments}
                  onChange={event => setAttachments(event.target.value)}
                  rows={2}
                />
              </label>
            </fieldset>
            {failure && <p role="status">{t(failure)}</p>}
            <Button type="submit" disabled={!writable || busy || !topic.trim()}>
              {t(busy ? 'working' : attempt ? 'checkCharterUpdate' : 'saveCharter')}
            </Button>
          </form>
        </ModalDialog>
      )}
    </>
  )
}
