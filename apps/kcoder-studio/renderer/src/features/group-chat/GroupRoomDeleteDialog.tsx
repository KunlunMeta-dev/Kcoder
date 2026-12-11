import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import { createGatewayGroupChat } from '@/kcoder/gatewayGroupChat'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomState } from '../../../../shared/generated/contracts'
import { isTerminalPhase } from './groupRoomRecord'

type DeleteStep =
  | { kind: 'close' | 'checkClose' }
  | { kind: 'delete'; sequence: number; checkedClose?: boolean }
  | { kind: 'checkDelete'; sequence: number }
  | { kind: 'reopen'; reason: 'roomChanged' | 'deleteNeedsTerminal' }

export function GroupRoomDeleteDialog({
  client,
  room,
  writable,
  isCurrent,
  onClose,
  onDeleted,
  refresh,
}: {
  client: GatewayClient
  room: GroupRoomState
  writable: boolean
  isCurrent: () => boolean
  onClose: () => void
  onDeleted: (roomId: string) => void
  refresh: () => void
}) {
  const { t } = useTranslation('groupChat')
  const [pending, setPending] = useState<GatewayClient | null>(null)
  const [step, setStep] = useState<DeleteStep>(() => isTerminalPhase(room)
    ? { kind: 'delete', sequence: room.lastSequence } : { kind: 'close' })
  const operation = useRef<AbortController | null>(null)
  const busy = pending === client
  const checkOnly = step.kind === 'checkClose'

  useEffect(
    () => () => {
      operation.current?.abort()
      operation.current = null
    },
    [client]
  )

  async function submit() {
    if (step.kind === 'reopen' || operation.current || !isCurrent() || (!writable && !checkOnly)) return
    const controller = new AbortController()
    operation.current = controller
    const live = () => operation.current === controller && isCurrent()
    setPending(client)
    const group = createGatewayGroupChat(client)
    let sequence = 'sequence' in step ? step.sequence : undefined
    try {
      if (checkOnly) {
        const page = await group.read(room.roomId, room.lastSequence, controller.signal)
        if (!live() || page.readOnly || page.observedThrough !== page.room.lastSequence ||
            !Number.isSafeInteger(page.room.lastSequence) || page.room.lastSequence <= room.lastSequence) return
        if (isTerminalPhase(page.room)) {
          // A lost close reply can only be checked here. Deletion needs another confirmation.
          setStep({ kind: 'delete', sequence: page.room.lastSequence, checkedClose: true })
        } else {
          setStep({ kind: 'reopen', reason: 'roomChanged' })
        }
        refresh()
        return
      }
      if (step.kind === 'close') {
        const receipt = await group.control('close', {
          roomId: room.roomId, expectedSequence: room.lastSequence,
        }, controller.signal)
        if (!live()) return
        if (receipt.room.phase !== 'closed' || !Number.isSafeInteger(receipt.room.lastSequence) ||
            receipt.room.lastSequence <= room.lastSequence) throw new Error('GROUP_CHAT_INVALID_RESPONSE')
        sequence = receipt.room.lastSequence
      }
      if (sequence === undefined) return
      const result = await group.deleteRoom(
        {
          roomId: room.roomId,
          expectedSequence: sequence,
          confirmed: true,
        },
        controller.signal
      )
      if (live()) onDeleted(result.roomId)
    } catch (error) {
      if (!live()) return
      const reason = error instanceof Error ? error.message : ''
      if (checkOnly) return
      if (reason === 'GROUP_CHAT_STALE' || reason === 'GROUP_CHAT_DELETE_NEEDS_TERMINAL') {
        setStep({ kind: 'reopen', reason: reason === 'GROUP_CHAT_STALE' ? 'roomChanged' : 'deleteNeedsTerminal' })
        refresh()
      } else if (sequence === undefined) {
        setStep({ kind: 'checkClose' })
      } else {
        setStep({ kind: 'checkDelete', sequence })
        if (step.kind === 'close') refresh()
      }
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setPending(null)
      }
    }
  }

  const closing = step.kind === 'close' || checkOnly
  const feedback = step.kind === 'reopen' ? step.reason
    : checkOnly ? 'closeBeforeDeleteUnconfirmed'
      : step.kind === 'checkDelete' ? 'deleteUnconfirmed'
        : step.kind === 'delete' && step.checkedClose ? 'closeBeforeDeleteConfirmed' : null
  const confirmLabel = busy ? 'working'
    : checkOnly ? 'checkCloseBeforeDelete'
      : step.kind === 'checkDelete' ? 'checkRoomDeletion'
        : closing ? 'closeAndDeleteRoom' : 'confirmRoomDeletion'
  return (
    <ModalDialog
      title={t(closing ? 'closeAndDeleteRoom' : 'deleteRoom')}
      testId="group-chat-delete-room"
      pending={busy}
      onClose={onClose}
      closeLabel={t('close')}
    >
      <p className="mt-4 text-text-secondary">
        {t(closing ? 'closeAndDeleteRoomExplanation' : 'deleteRoomExplanation', {
          topic: room.charter.topic.trim() || t('untitledRoom'),
        })}
      </p>
      {feedback && (
        <p role="status" className="mt-2">
          {t(feedback)}
        </p>
      )}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button
          type="button"
          variant={checkOnly ? 'outline' : 'destructive'}
          disabled={busy || step.kind === 'reopen' || (!writable && !checkOnly)}
          onClick={() => void submit()}
        >
          {t(confirmLabel)}
        </Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
          {t('close')}
        </Button>
      </div>
    </ModalDialog>
  )
}
