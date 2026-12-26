import { GroupMemberModeSelect } from './GroupMemberModeSelect'
import type { StudioWorkMode } from '../../../../shared/generated/contracts'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import { createGatewayGroupChat } from '@/kcoder/gatewayGroupChat'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type {
  GroupChatMemberJoinParams,
  GroupRoomState,
} from '../../../../shared/generated/contracts'
import type { GroupChatModelChoice } from './GroupChatCreateDialog'
import { modelKey } from './groupRoomPresentation'

const field =
  'w-full min-w-0 rounded-lg border border-border bg-background px-3 py-2 text-base text-text-primary focus-visible:ring-2 focus-visible:ring-focus/60 max-md:min-h-11'

export function GroupMemberJoinDialog({
  client,
  room,
  models,
  modelStatus,
  writable,
  refresh,
  onClose,
}: {
  client: GatewayClient
  room: GroupRoomState
  models: readonly GroupChatModelChoice[]
  modelStatus?: 'loading' | 'error'
  writable: boolean
  refresh: () => void
  onClose: () => void
}) {
  const { t } = useTranslation('groupChat')
  const [name, setName] = useState(() => {
    const used = new Set(room.members.map(member => member.profile.displayName))
    let number = room.members.filter(member => member.profile.role !== 'recorder').length + 1
    while (used.has(t('memberNumber', {number}))) number += 1
    return t('memberNumber', {number})
  })
  const [mode, setMode] = useState<StudioWorkMode>('kcoder')
  const [selected, setSelected] = useState('')
  const [consent, setConsent] = useState(false)
  const [attempt, setAttempt] = useState<GroupChatMemberJoinParams | null>(null)
  const [pending, setPending] = useState<GatewayClient | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const operation = useRef<AbortController | null>(null)
  const busy = pending === client
  const choice = models.find(model => modelKey(model) === selected)
  const present = room.members.filter(member => member.status.state !== 'removed')
  const newProvider =
    choice &&
    present.length > 0 &&
    !present.some(member => member.profile.modelSelection.provider === choice.provider)
  const admitted =
    attempt &&
    room.lastSequence > attempt.expectedSequence &&
    room.members.some(
      ({ profile }) =>
        profile.displayName === attempt.member.displayName &&
        profile.workMode === attempt.member.workMode &&
        profile.modelSelection.provider === attempt.member.provider &&
        profile.modelSelection.model === attempt.member.model
    )
  const canJoin =
    writable &&
    !['closed', 'finalized'].includes(room.phase) &&
    (room.phase === 'discussing' || !!room.paused)
  const canSubmit =
    canJoin &&
    !busy &&
    !admitted &&
    (!!attempt || (!!name.trim() && !!choice && (!newProvider || consent)))

  useEffect(
    () => () => {
      operation.current?.abort()
      operation.current = null
    },
    [client]
  )

  async function submit() {
    if (!canSubmit || operation.current) return
    const original =
      attempt ??
      (choice && {
        roomId: room.roomId,
        expectedSequence: room.lastSequence,
        member: {
          displayName: name.trim(),
          workMode: mode,
          provider: choice.provider,
          model: choice.model,
        },
        allowMultipleProviders: consent,
      })
    if (!original) return
    const controller = new AbortController()
    operation.current = controller
    setAttempt(original)
    setPending(client)
    setFailure(null)
    try {
      await createGatewayGroupChat(client).joinMember(original, controller.signal)
      if (operation.current === controller) onClose()
    } catch (error) {
      if (operation.current !== controller) return
      const label = error instanceof Error ? error.message : ''
      const known: Record<string, string> = {
        GROUP_CHAT_STALE: 'roomChanged',
        GROUP_CHAT_MEMBER_LIMIT: 'memberJoinLimit',
        GROUP_CHAT_MEMBER_JOIN_INVALID: 'memberJoinInvalid',
        GROUP_CHAT_MEMBER_JOIN_UNAVAILABLE: 'memberJoinUnavailable',
        GROUP_CHAT_MEMBER_PROVIDER_CONFIRMATION_REQUIRED:
          'issue.GROUP_CHAT_CONFIRM_MULTIPLE_PROVIDERS',
        GROUP_CHAT_CHARTER_TOO_LARGE: 'issue.GROUP_CHAT_CHARTER_TOO_LARGE',
      }
      if (known[label]) setAttempt(null)
      setFailure(known[label] ?? 'commandUnconfirmed')
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setPending(null)
        refresh()
      }
    }
  }

  return (
    <ModalDialog
      title={t('joinMember')}
      testId="group-chat-join-member"
      pending={busy}
      onClose={onClose}
      closeLabel={t('close')}
    >
      <form
        className="mt-4 space-y-3"
        onSubmit={event => {
          event.preventDefault()
          void submit()
        }}
      >
        <p className="text-text-secondary">{t('memberJoinTiming')}</p>
        <fieldset className="space-y-3" disabled={!canJoin || busy || !!attempt}>
          <label className="block space-y-1">
            <span>{t('memberName')}</span>
            <input className={field} value={name} onChange={event => setName(event.target.value)} />
          </label>
          <GroupMemberModeSelect
            value={mode}
            officeAvailable={client.supportsExperimental?.('groupChatOfficeReadV1') === true}
            onChange={setMode}
          />
          <label className="block space-y-1">
            <span>{t('model')}</span>
            <select
              aria-label={t('model')}
              className={field}
              value={selected}
              onChange={event => {
                setSelected(event.target.value)
                setConsent(false)
              }}
            >
              <option value="">{t('chooseModel')}</option>
              {models.map(model => (
                <option key={modelKey(model)} value={modelKey(model)}>
                  {model.label}
                </option>
              ))}
            </select>
          </label>
          {newProvider && (
            <label className="flex min-h-11 items-center gap-2">
              <input
                type="checkbox"
                checked={consent}
                onChange={event => setConsent(event.target.checked)}
              />
              {t('confirmMultipleProviders')}
            </label>
          )}
        </fieldset>
        <div role="status" className="text-text-secondary">
          {admitted
            ? t('memberJoined')
            : failure
              ? t(failure)
              : modelStatus
                ? t(modelStatus === 'loading' ? 'modelLoading' : 'modelError')
                : !models.length && t('noModels')}
        </div>
        <Button type="submit" disabled={!canSubmit}>
          {t(busy ? 'working' : attempt ? 'checkMemberJoin' : 'confirmJoinMember')}
        </Button>
      </form>
    </ModalDialog>
  )
}
