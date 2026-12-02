import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import { createGatewayGroupChat } from '@/kcoder/gatewayGroupChat'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomState } from '../../../../shared/generated/contracts'

export function GroupRoomDeleteDialog({
  client,
  room,
  onClose,
  onDeleted,
  refresh,
}: {
  client: GatewayClient
  room: GroupRoomState
  onClose: () => void
  onDeleted: (roomId: string) => void
  refresh: () => void
}) {
  const { t } = useTranslation('groupChat')
  const [pending, setPending] = useState<GatewayClient | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const operation = useRef<AbortController | null>(null)
  const busy = pending === client
  const mustReopen = failure === 'roomChanged' || failure === 'deleteNeedsTerminal'

  useEffect(
    () => () => {
      operation.current?.abort()
      operation.current = null
    },
    [client]
  )

  async function submit() {
    if (mustReopen || operation.current) return
    const controller = new AbortController()
    operation.current = controller
    setPending(client)
    setFailure(null)
    try {
      const result = await createGatewayGroupChat(client).deleteRoom(
        {
          roomId: room.roomId,
          expectedSequence: room.lastSequence,
          confirmed: true,
        },
        controller.signal
      )
      if (operation.current === controller) onDeleted(result.roomId)
    } catch (error) {
      if (operation.current !== controller) return
      const reason = error instanceof Error ? error.message : ''
      const label =
        reason === 'GROUP_CHAT_STALE'
          ? 'roomChanged'
          : reason === 'GROUP_CHAT_DELETE_NEEDS_TERMINAL'
            ? 'deleteNeedsTerminal'
            : 'deleteUnconfirmed'
      setFailure(label)
      if (label !== 'deleteUnconfirmed') refresh()
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setPending(null)
      }
    }
  }

  return (
    <ModalDialog
      title={t('deleteRoom')}
      testId="group-chat-delete-room"
      pending={busy}
      onClose={onClose}
      closeLabel={t('close')}
    >
      <p className="mt-4 text-text-secondary">
        {t('deleteRoomExplanation', { topic: room.charter.topic.trim() || t('untitledRoom') })}
      </p>
      {failure && (
        <p role="status" className="mt-2">
          {t(failure)}
        </p>
      )}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button
          type="button"
          variant="destructive"
          disabled={busy || mustReopen}
          onClick={() => void submit()}
        >
          {t(
            busy
              ? 'working'
              : failure === 'deleteUnconfirmed'
                ? 'checkRoomDeletion'
                : 'confirmRoomDeletion'
          )}
        </Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
          {t('close')}
        </Button>
      </div>
    </ModalDialog>
  )
}
