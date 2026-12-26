import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { createGatewayGroupChat } from '@/kcoder/gatewayGroupChat'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type {
  GroupChatBudgetExtendParams,
  GroupRoomState,
  PublicGroupEvent,
} from '../../../../shared/generated/contracts'

type Attempt = {
  params: GroupChatBudgetExtendParams
  newTokens: number | null
  newMessages: number | null
}

export function GroupBudgetExtension({
  client,
  room,
  events,
  writable,
  refresh,
}: {
  client: GatewayClient
  room: GroupRoomState
  events: readonly PublicGroupEvent[]
  writable: boolean
  refresh: () => void
}) {
  const { t } = useTranslation('groupChat')
  const [open, setOpen] = useState(false)
  const [tokens, setTokens] = useState('')
  const [messages, setMessages] = useState('')
  const [attempt, setAttempt] = useState<Attempt | null>(null)
  const [pending, setPending] = useState<GatewayClient | null>(null)
  const operation = useRef<AbortController | null>(null)
  useEffect(
    () => () => {
      operation.current?.abort()
      operation.current = null
    },
    [client, room.roomId]
  )
  const done =
    attempt &&
    events.some(
      event =>
        !('withheld' in event) &&
        event.kind === 'BudgetExtended' &&
        event.sequence === attempt.params.expectedSequence + 1 &&
        event.payload.reason === 'user_extended' &&
        (event.payload.budget.totalTokens ?? null) === attempt.newTokens &&
        (event.payload.budget.discussionMessages ?? null) === attempt.newMessages
    )
  const busy = pending === client
  const tokenLimit = room.budget.totalTokens ?? null
  const messageLimit = room.budget.discussionMessages ?? null
  const nextTokens = tokenLimit === null ? null : tokenLimit + Number(tokens)
  const nextMessages = messageLimit === null ? null : messageLimit + Number(messages)
  const valid =
    Number.isSafeInteger(Number(tokens)) &&
    Number(tokens) >= 0 &&
    Number.isSafeInteger(Number(messages)) &&
    Number(messages) >= 0 &&
    (Number(tokens) > 0 || Number(messages) > 0) &&
    (tokenLimit !== null || Number(tokens) === 0) &&
    (messageLimit !== null || Number(messages) === 0) &&
    (nextTokens === null || Number.isSafeInteger(nextTokens)) &&
    (nextMessages === null || nextMessages <= 0xffffffff)
  async function submit() {
    if (!writable || operation.current || done || (!attempt && !valid)) return
    const controller = new AbortController()
    operation.current = controller
    const original = attempt ?? {
      params: {
        roomId: room.roomId,
        expectedSequence: room.lastSequence,
        totalTokens: Number(tokens),
        discussionMessages: Number(messages),
      },
      newTokens: nextTokens,
      newMessages: nextMessages,
    }
    setAttempt(original)
    setPending(client)
    try {
      const group = createGatewayGroupChat(client)
      if (attempt) {
        await group.extendBudget(original.params, controller.signal)
      } else {
        await group.withCurrentBudget(room, location => {
          const params = { ...original.params, ...location }
          setAttempt({ ...original, params })
          return group.extendBudget(params, controller.signal)
        }, controller.signal)
      }
      if (operation.current === controller) {
        setOpen(false)
        setAttempt(null)
        setTokens('')
        setMessages('')
      }
    } catch {
      // The original sequence fences both a replay and a result that arrived after disconnect.
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setPending(null)
        refresh()
      }
    }
  }

  return !open ? (
    <Button type="button" variant="outline" disabled={!writable} onClick={() => setOpen(true)}>
      {t('extendBudget')}
    </Button>
  ) : (
    <form
      aria-label={t('extendBudget')}
      className="space-y-2 rounded-lg border border-border p-2"
      onSubmit={event => {
        event.preventDefault()
        void submit()
      }}
    >
      <fieldset className="grid gap-2 sm:grid-cols-2" disabled={!writable || !!attempt || busy}>
        {tokenLimit !== null && (
          <label className="block space-y-1">
            <span>{t('extraTokens')}</span>
            <input
              type="number"
              min="0"
              value={tokens}
              onChange={event => setTokens(event.target.value)}
              className="w-full rounded-lg border border-border bg-background px-2 py-1"
            />
          </label>
        )}
        {messageLimit !== null && (
          <label className="block space-y-1">
            <span>{t('extraDiscussionMessages')}</span>
            <input
              type="number"
              min="0"
              value={messages}
              onChange={event => setMessages(event.target.value)}
              className="w-full rounded-lg border border-border bg-background px-2 py-1"
            />
          </label>
        )}
      </fieldset>
      {attempt && !busy && <p role="status">{t(done ? 'budgetExtended' : 'budgetUnconfirmed')}</p>}
      <div className="flex flex-wrap gap-2">
        {!done && (
          <Button type="submit" disabled={!writable || busy || (!attempt && !valid)}>
            {t(busy ? 'working' : attempt ? 'checkBudgetExtension' : 'confirmBudgetExtension')}
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            setOpen(false)
            if (done) {
              setAttempt(null)
              setTokens('')
              setMessages('')
            }
          }}
        >
          {t('close')}
        </Button>
        {attempt && !done && !busy && room.lastSequence > attempt.params.expectedSequence && (
          <Button type="button" variant="outline" onClick={() => setAttempt(null)}>
            {t('editNewBudgetExtension')}
          </Button>
        )}
      </div>
    </form>
  )
}
