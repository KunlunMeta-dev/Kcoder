import { useEffect, useId, useRef, useState } from 'react'
import { ActionMenu } from '@/components/common/ActionMenu'
import { Bot, SlidersHorizontal, UserRound } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import {
  createGatewayGroupChat,
  GROUP_CHAT_ARBITRATION_CAPABILITY,
  GROUP_CHAT_DECISION_POLICY_CAPABILITY,
} from '@/kcoder/gatewayGroupChat'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type {
  GroupChatArbitrationSetParams,
  GroupRoomState,
} from '../../../../shared/generated/contracts'
import { isTerminalPhase } from './groupRoomRecord'

const rejected: Record<string, string> = {
  GROUP_CHAT_STALE: 'roomChanged',
  GROUP_CHAT_INVALID_COMMAND: 'commandRejected',
  GROUP_CHAT_INVALID_STATE: 'commandRejected',
}

/**
 * Chooses who settles decisions: with model auto arbitration on, clear vote
 * winners are adopted and ties go to the arbiter; off, every decision waits
 * for the user. The host allows the change while the room is paused.
 */
export function GroupArbitrationSwitch({
  client,
  room,
  writable,
  refresh,
  compact = false,
}: {
  client: GatewayClient | null
  room: GroupRoomState
  writable: boolean
  refresh: () => void
  /** Inline in the composer's toolbar: the label and the switch, with its notes on demand. */
  compact?: boolean
}) {
  const { t } = useTranslation('groupChat')
  const modelChoice = t(room.policy.decisionPolicyVersion === 2 || room.policy.displaySummaries ? 'autoArbitration.modelChoice' : 'autoArbitration.legacyLabel')
  const manualChoice = t('autoArbitration.manualChoice')
  const hint = useId()
  const [attempt, setAttempt] = useState<{
    client: GatewayClient
    params: GroupChatArbitrationSetParams
  } | null>(null)
  const [pending, setPending] = useState<GatewayClient | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const operation = useRef<AbortController | null>(null)
  useEffect(
    () => () => {
      operation.current?.abort()
      operation.current = null
    },
    [client, room.roomId]
  )

  const enabled = room.policy.autoAdoptDecisions === true
  const modern = room.policy.decisionPolicyVersion === 2
  const modelArbitration = modern || room.policy.displaySummaries === true
  const supported = client?.supportsExperimental?.(GROUP_CHAT_ARBITRATION_CAPABILITY) === true &&
    (!modern || client.supportsExperimental?.(GROUP_CHAT_DECISION_POLICY_CAPABILITY) === true)
  const ended = isTerminalPhase(room)
  const owned =
    !!attempt && attempt.client === client && attempt.params.roomId === room.roomId ? attempt : null
  // A lost receipt is settled by the room's durable policy, never by resending blindly.
  const confirmed = !!owned && enabled === owned.params.enabled
  const busy = !!client && pending === client
  const blocker = !supported ? 'unsupported' : ended ? 'ended' : null
  const disabled = !client || !writable || busy || !!blocker
  const message = failure && !confirmed ? failure : null

  async function change(next: boolean) {
    if (disabled || !client || operation.current) return
    const params = { roomId: room.roomId, expectedSequence: room.lastSequence, enabled: next }
    const controller = new AbortController()
    operation.current = controller
    setAttempt({ client, params })
    setPending(client)
    setFailure(null)
    try {
      const group = createGatewayGroupChat(client)
      await group.withCurrentSequence(room, location => {
        const current = { ...params, ...location }
        setAttempt({ client, params: current })
        return group.setArbitration(current, controller.signal)
      }, controller.signal)
      if (operation.current === controller) setAttempt(null)
    } catch (error) {
      if (operation.current !== controller) return
      const reason = error instanceof Error ? error.message : ''
      if (rejected[reason]) setAttempt(null)
      setFailure(rejected[reason] ?? 'autoArbitration.unconfirmed')
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setPending(null)
        refresh()
      }
    }
  }

  return (
    <div
      data-testid="group-chat-auto-arbitration"
      className={compact ? 'flex flex-wrap items-center gap-2' : 'space-y-1'}
    >
      <ActionMenu
        testId="group-chat-arbitration-menu"
        icon={SlidersHorizontal}
        placement="top-start"
        disabled={disabled}
        ariaLabel={t('autoArbitration.selector', { mode: enabled ? modelChoice : manualChoice })}
        triggerClassName="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary hover:bg-muted hover:text-text-primary disabled:opacity-40"
        items={[
          { testId: 'group-arbitration-model', label: modelChoice, icon: Bot, checked: enabled,
            onSelect: () => { if (!enabled) return change(true) } },
          { testId: 'group-arbitration-manual', label: manualChoice, icon: UserRound, checked: !enabled,
            onSelect: () => { if (enabled) return change(false) } },
        ]}
      />
      <p id={hint} className={compact ? 'sr-only' : 'text-text-secondary'}>
        {t(enabled
          ? modelArbitration ? 'autoArbitration.onDescription' : 'autoArbitration.legacyOnDescription'
          : 'autoArbitration.offDescription')}
      </p>
      {blocker && (
        <p className={compact ? 'sr-only' : 'text-text-secondary'} data-testid="group-chat-auto-arbitration-blocked">
          {t(`autoArbitration.${blocker}`)}
        </p>
      )}
      <p
        role="status"
        className={cn('text-text-secondary', compact && !busy && !message && 'sr-only')}
      >
        {busy ? t('working') : message ? t(message) : null}
      </p>
    </div>
  )
}
