import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Plus, Trash2, Users } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ToolbarDialog } from '@/components/ui/toolbar-dialog'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { GroupMemberExpertPicker, type GroupExpertTarget } from './GroupMemberExpertPicker'
import { GroupMemberModeSelect } from './GroupMemberModeSelect'
import { modelKey } from './groupRoomPresentation'
import type { GroupChatSource } from './groupChatReview'
import {
  DEFAULT_WORK_MODE,
  GROUP_TEMPLATES,
  MAX_DELIBERATING_MEMBERS,
  memberDisplayNames,
  withRecorder,
  type GroupTemplateId,
  type ModelRef,
} from './groupChatDraft'
import { useTranslation } from '@/hooks/useTranslation'
import { createRandomUuid } from '@/lib/random-id'
import { createGatewayGroupChat, GROUP_CHAT_DECISION_POLICY_CAPABILITY } from '@/kcoder/gatewayGroupChat'
import { GatewayRpcError } from '@/kcoder/gatewayRpc'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import { isGroupChatValidateResult } from '../../../../shared/generated/contracts'
import type {
  GroupChatCharterDraft,
  GroupChatDraft,
  GroupChatMemberDraft,
  GroupChatValidateResult,
  GroupRoomState,
} from '../../../../shared/generated/contracts'

export interface GroupChatModelChoice {
  provider: string
  model: string
  label: string
}

export interface GroupCreateAttempt {
  scopeKey: string
  clientRequestId: string
  decisionPolicyV2?: boolean
  /** Client-only alias, never included in the shared charter or create request. */
  localAlias?: string
  draft: GroupChatDraft
  /** The conversation the room is started from, kept with the attempt it was sent with. */
  source?: GroupChatSource
}

interface Props {
  scopeKey: string
  client: GatewayClient | null
  models: readonly GroupChatModelChoice[]
  expertTarget?: GroupExpertTarget
  modelStatus?: 'loading' | 'error'
  attempt: GroupCreateAttempt | null
  /** Charter fields a caller fills in for a new draft; ignored while an attempt is restored. */
  prefill?: GroupChatCharterDraft
  /** Starts the room from this conversation; ignored while an attempt is restored. */
  source?: GroupChatSource
  onAttemptChange: (scopeKey: string, attempt: GroupCreateAttempt | null, resolvedRequestId?: string) => void
  allowLocalAlias?: boolean
  onCreated: (scopeKey: string, room: GroupRoomState, localAlias?: string) => void
  onClose: () => void
}

interface MemberRow {
  key: number
  member: GroupChatMemberDraft
  /** An empty nickname uses the numbered room name. */
  named: boolean
  expertLabel?: string
}

type RequestState = { client: GatewayClient }
type Review = {
  client: GatewayClient
  draftKey: string
  result: GroupChatValidateResult
}

const standardField =
  'w-full min-w-0 rounded-lg border border-border bg-background px-3 py-2 text-base text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/60 max-md:min-h-11'

const NO_MODEL: ModelRef = { provider: '', model: '' }

function memberRow(key: number, model: ModelRef, role?: GroupChatMemberDraft['role']): MemberRow {
  return {
    key,
    named: false,
    member: {
      displayName: '',
      workMode: DEFAULT_WORK_MODE,
      provider: model.provider,
      model: model.model,
      ...(role ? { role } : {}),
    },
  }
}

const fieldLabel = 'text-sm font-semibold text-foreground'

function ModelSelect({
  label,
  value,
  models,
  onChange,
}: {
  label: string
  value: ModelRef
  models: readonly GroupChatModelChoice[]
  onChange: (model: ModelRef) => void
}) {
  const { t } = useTranslation('groupChat')
  return (
    <label className="block min-w-0 flex-1 space-y-1">
      <span className={fieldLabel}>{label}</span>
      <SettingsSelect
        aria-label={label}
        className="w-full min-w-0 max-md:min-h-11"
        value={modelKey(value)}
        onChange={event => {
          const choice = models.find(option => modelKey(option) === event.target.value)
          const { provider, model } = choice ?? NO_MODEL
          if (modelKey({ provider, model }) !== modelKey(value)) onChange({ provider, model })
        }}
      >
        <option value={modelKey(NO_MODEL)}>{t('chooseModel')}</option>
        {value.model && !models.some(option => modelKey(option) === modelKey(value)) && (
          <option value={modelKey(value)}>
            {value.model}
          </option>
        )}
        {models.map(option => (
          <option key={modelKey(option)} value={modelKey(option)}>
            {option.label}
          </option>
        ))}
      </SettingsSelect>
    </label>
  )
}

export function GroupChatCreateDialog(props: Props) {
  return (
    <GroupChatCreateEditor
      key={props.scopeKey}
      {...props}
      attempt={props.attempt?.scopeKey === props.scopeKey ? props.attempt : null}
    />
  )
}

/**
 * Creating a room needs only its members and host. The topic is given in the room
 * afterwards; limits, names, work modes, experts and the recorder model are optional
 * advanced settings, and a template fills in the rest.
 */
function GroupChatCreateEditor({
  scopeKey,
  client,
  models,
  modelStatus,
  expertTarget,
  attempt,
  prefill,
  source: requestedSource,
  onAttemptChange,
  onCreated,
  allowLocalAlias,
  onClose,
}: Props) {
  const { t, i18n } = useTranslation('groupChat')
  const webDescription = useId()
  const ownerName = useId()
  const templateName = useId()
  const initial = attempt?.draft
  // Only the conversation review hand-off provides a prefill. Keep that
  // opening context when the parent records an in-flight create attempt.
  const [fromReview] = useState(() => !!prefill && !attempt && !requestedSource)
  const field = fromReview
    ? 'min-h-9 w-full min-w-0 rounded-lg border border-border bg-background px-3 py-1.5 text-sm text-text-primary focus-visible:border-focus focus-visible:outline-none max-md:min-h-11'
    : standardField
  const [localAlias, setLocalAlias] = useState(attempt?.localAlias ?? '')
  const [source, setSource] = useState(() => (attempt ? attempt.source : requestedSource))
  // A definitive rejection releases the request ID while keeping the opened draft.
  const [charter] = useState(() => initial?.charter ?? prefill)
  const [template, setTemplate] = useState<GroupTemplateId>('standard')
  const [members, setMembers] = useState<MemberRow[]>(() =>
    initial
      ? initial.members
          .filter(member => member.role !== 'recorder')
          .map((member, key) => ({ key, member, named: true }))
      : GROUP_TEMPLATES.standard.roles.map((role, key) =>
          memberRow(key, models[0] ?? NO_MODEL, role)
        )
  )
  const nextMember = useRef(members.length)
  // Tracked by row key so removing another member keeps the same host.
  const [ownerKey, setOwnerKey] = useState(() => {
    const saved = initial?.author
    return saved !== undefined && saved < members.length ? saved : 0
  })
  const ownerIndex = Math.max(
    0,
    members.findIndex(row => row.key === ownerKey)
  )
  const [advancedRow, setAdvancedRow] = useState<number | null>(null)
  const [expertEditor, setExpertEditor] = useState<number | null>(null)
  const savedRecorder = initial?.members.find(member => member.role === 'recorder')
  const [useRecorder, setUseRecorder] = useState(
    initial ? !!savedRecorder : GROUP_TEMPLATES.standard.recorder
  )
  // Empty means the recorder uses the host's model.
  const [recorderChoice, setRecorderChoice] = useState<ModelRef>(() =>
    savedRecorder ? { provider: savedRecorder.provider, model: savedRecorder.model } : NO_MODEL
  )
  // Empty limits mean no product limit; only a filled field sends one.
  const [tokens, setTokens] = useState(initial?.budget?.totalTokens?.toString() ?? '')
  const [discussion, setDiscussion] = useState(
    initial?.budget?.discussionMessages?.toString() ?? ''
  )
  const [multiple, setMultiple] = useState(initial ? initial.allowMultipleProviders === true : true)
  const [web, setWeb] = useState(initial ? initial.webEnabled === true : true)
  const webAvailable = client?.supportsExperimental?.('groupChatWebV1') === true
  const [request, setRequest] = useState<RequestState | null>(null)
  const [review, setReview] = useState<Review | null>(null)
  const [failed, setFailed] = useState<{ client: GatewayClient; label: string } | null>(null)
  const operation = useRef<AbortController | null>(null)

  useEffect(
    () => () => {
      operation.current?.abort()
      operation.current = null
    },
    [client]
  )

  // Models load after the dialog opens: a row still without a model shows and sends
  // the first one until the user picks another.
  const firstModel = models[0]
  const effective = (member: GroupChatMemberDraft): GroupChatMemberDraft =>
    member.model || !firstModel || initial
      ? member
      : { ...member, provider: firstModel.provider, model: firstModel.model }

  const owner = members[ownerIndex] ? effective(members[ownerIndex].member) : undefined
  const recorder: ModelRef = recorderChoice.model
    ? recorderChoice
    : owner
      ? { provider: owner.provider, model: owner.model }
      : NO_MODEL
  const names = memberDisplayNames(
    members.map((row, index) => ({
      named: row.named,
      displayName: row.member.displayName,
      fallback: t('memberNumber', { number: index + 1 }),
    }))
  )
  const deliberating = members.map((row, index) => ({
    ...effective(row.member),
    displayName: names[index] || t('memberNumber', { number: index + 1 }),
  }))
  const roster = useRecorder
    ? withRecorder(deliberating, recorder, t('recorder'), ownerIndex)
    : { members: deliberating, author: ownerIndex }
  const providers = new Set(roster.members.map(member => member.provider).filter(Boolean))
  const crossesProviders = providers.size > 1
  const draft: GroupChatDraft = {
    charter: {
      topic: charter?.topic?.trim() ?? '',
      goal: charter?.goal?.trim() ?? '',
      ...(charter?.background?.trim() ? { background: charter.background.trim() } : {}),
      ...(charter?.attachments?.length ? { attachments: charter.attachments } : {}),
    },
    ...roster,
    budget: {
      ...(tokens ? { totalTokens: Number(tokens) } : {}),
      ...(discussion ? { discussionMessages: Number(discussion) } : {}),
    },
    language: i18n.resolvedLanguage === 'en' ? 'en' : 'zh-CN',
    ...(crossesProviders && multiple ? { allowMultipleProviders: true } : {}),
    ...(webAvailable && web ? { webEnabled: true } : {}),
  }
  const draftKey = JSON.stringify(draft)
  const validation =
    review?.client === client && review?.draftKey === draftKey ? review.result : null
  const pending = request?.client === client
  const inputLocked = pending || !!attempt
  const hasDraft =
    roster.members.every(member => !!member.provider && !!member.model) &&
    (!tokens || (Number.isSafeInteger(Number(tokens)) && Number(tokens) > 0)) &&
    (!discussion || (Number.isSafeInteger(Number(discussion)) && Number(discussion) > 0)) &&
    (!crossesProviders || multiple)

  function applyTemplate(id: GroupTemplateId) {
    setTemplate(id)
    setMembers(current => current.map((row, index) => {
      const member = { ...row.member }
      delete member.role
      if (id === 'review' && index === current.length - 1) member.role = 'devils_advocate'
      return { ...row, member }
    }))
  }

  function updateMember(key: number, update: Partial<GroupChatMemberDraft>, expertLabel?: string) {
    setMembers(rows =>
      rows.map(row =>
        row.key === key
          ? {
              ...row,
              named: row.named || update.displayName !== undefined,
              member: { ...row.member, ...update },
              expertLabel: 'expert' in update ? expertLabel : row.expertLabel,
            }
          : row
      )
    )
  }

  function removeMember(key: number) {
    setMembers(rows => {
      const kept = rows.filter(row => row.key !== key)
      if (template !== 'review' || kept.some(row => row.member.role === 'devils_advocate')) return kept
      return kept.map((row, index) => index === kept.length - 1 ? {...row, member:{...row.member, role:'devils_advocate'}} : row)
    })
    if (expertEditor === key) setExpertEditor(null)
  }

  async function execute() {
    if (!client || operation.current || (!attempt && !hasDraft)) return
    const controller = new AbortController()
    operation.current = controller
    setRequest({ client })
    setFailed(null)
    const api = createGatewayGroupChat(client)
    // Keep the original draft and ID until the owning page receives a definite outcome.
    const original: GroupCreateAttempt = attempt ?? {
      scopeKey,
      clientRequestId: createRandomUuid(),
      ...(allowLocalAlias && localAlias.trim() ? { localAlias: localAlias.trim() } : {}),
      draft,
      ...(client.supportsExperimental?.(GROUP_CHAT_DECISION_POLICY_CAPABILITY) === true
        ? { decisionPolicyV2: true } : {}),
      ...(source ? { source } : {}),
    }
    const { clientRequestId, draft: submittedDraft, source: submittedSource } = original
    onAttemptChange(scopeKey, original)
    try {
      const result = await api.create(
        {
          clientRequestId,
          draft: submittedDraft,
          ...(original.decisionPolicyV2 ? { decisionPolicyV2: true } : {}),
          ...(submittedSource ? { sourceThreadId: submittedSource.threadId } : {}),
        },
        controller.signal
      )
      if (operation.current === controller) {
        onAttemptChange(scopeKey, null, clientRequestId)
        if (original.localAlias) onCreated(scopeKey, result.room, original.localAlias)
        else onCreated(scopeKey, result.room)
      }
    } catch (error) {
      if (operation.current === controller) {
        const message = error instanceof Error ? error.message : ''
        const disabled = message === 'GROUP_CHAT_DISABLED' || message === 'GROUP_CHAT_UNSUPPORTED'
        const invalidDraft = error instanceof GatewayRpcError && error.code === -32602 &&
          message === 'GROUP_CHAT_INVALID_DRAFT'
        const gitUnavailable = error instanceof GatewayRpcError && error.code === -32000 &&
          message === 'GROUP_CHAT_GIT_UNAVAILABLE'
        // A connection that now rejects a request does not settle an older,
        // potentially committed attempt. Native checks the creation journal before draft and Git validation.
        const rejected = invalidDraft || gitUnavailable || (!attempt && (disabled ||
          (error instanceof GatewayRpcError && error.code === -32602)))
        if (rejected) {
          onAttemptChange(scopeKey, null, clientRequestId)
          if (invalidDraft &&
            isGroupChatValidateResult(error.data) && error.data.errors.length > 0) {
            setReview({ client, draftKey, result: error.data })
            return
          }
          setReview(null)
        }
        const label = gitUnavailable ? 'creationGitUnavailable'
          : disabled ? 'creationUnsupported'
          : message === 'GROUP_CHAT_CREATION_SOURCE_UNAVAILABLE' ? 'creationSourceUnavailable'
          : message === 'GROUP_CHAT_CREATION_REQUEST_CONFLICT' ? 'creationConflict'
          : message === 'GROUP_CHAT_AUTHORITY_UNAVAILABLE' ? 'creationAuthorityUnavailable'
          : rejected ? 'creationRejected' : 'creationUnconfirmed'
        setFailed({ client, label })
      }
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setRequest(null)
      }
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void execute()
  }

  const issueOwner = (index: number) =>
    useRecorder && index === roster.members.length - 1
      ? t('recorder')
      : (deliberating[index]?.displayName ?? t('memberNumber', { number: index + 1 }))

  const removeControl = (key: number, index: number) => {
    if (members.length <= 2) return null
    const label = t('removeMember', { number: index + 1 })
    return (
      <Button
        variant="ghost"
        size={fromReview ? 'icon' : 'sm'}
        type="button"
        className={fromReview ? '-mr-1.5 ml-auto size-8 shrink-0 max-md:size-11' : 'max-md:min-h-11'}
        title={fromReview ? label : undefined}
        aria-label={fromReview ? label : undefined}
        onClick={() => removeMember(key)}
      >
        {fromReview ? <Trash2 aria-hidden="true" /> : label}
      </Button>
    )
  }

  const editor = (
      <form className="flex min-h-0 flex-col" onSubmit={submit}>
        <div className={fromReview
          ? 'min-h-0 min-w-0 space-y-4 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5 [&_fieldset]:min-w-0 [&_input]:accent-text-primary max-md:[&_button]:min-h-11'
          : 'min-h-0 space-y-5 overflow-y-auto pr-1 pb-4'}>
        {source && (
          <div
            className="flex flex-wrap items-center gap-2 rounded-lg border border-border px-3 py-2"
            data-testid="group-chat-create-source"
          >
            <span className="min-w-0 flex-1 break-words">
              {t('source.fromConversation', { title: source.title || t('source.untitled') })}
            </span>
            {!attempt && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={inputLocked}
                onClick={() => setSource(undefined)}
              >
                {t('source.remove')}
              </Button>
            )}
            <p className="w-full text-text-secondary">{t('source.hint')}</p>
          </div>
        )}

        {allowLocalAlias && (
          <label className="block space-y-1">
            <span className={fieldLabel}>{t('localAlias')}</span>
            <input className={field} value={localAlias} maxLength={100} disabled={inputLocked}
              aria-label={t('localAlias')} onChange={event => setLocalAlias(event.target.value)} />
            <span className="block text-sm text-text-secondary">{t('localAliasHint')}</span>
          </label>
        )}
        {!initial && (
          <fieldset className="space-y-2" disabled={inputLocked}>
            <legend className={fieldLabel}>{t('template')}</legend>
            <div className={fromReview ? 'grid gap-2 sm:grid-cols-2' : 'flex flex-wrap gap-2'} data-testid="group-chat-create-template">
              {(Object.keys(GROUP_TEMPLATES) as GroupTemplateId[]).map(id => (
                <label
                  key={id}
                  className={fromReview
                    ? 'flex min-h-11 min-w-0 cursor-pointer items-center gap-2 rounded-lg border border-border/70 px-3 py-1 hover:bg-surface/50 has-[:checked]:border-text-primary/30 has-[:checked]:bg-surface has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-focus'
                    : 'flex min-h-11 items-center gap-2 rounded-lg px-3 py-1 has-[:checked]:bg-muted'}
                >
                  <input
                    type="radio"
                    name={templateName}
                    checked={template === id}
                    onChange={() => applyTemplate(id)}
                  />
                  {t(`templates.${id}`)}
                </label>
              ))}
            </div>
          </fieldset>
        )}

        <fieldset
          className={fromReview
            ? members.length % 2 === 0 ? 'grid gap-3 sm:grid-cols-2' : 'grid gap-3 md:grid-cols-3'
            : 'space-y-2'}
          disabled={inputLocked}
          data-testid="group-chat-create-arbiter"
        >
          <legend className={fromReview ? 'mb-2 text-sm font-semibold' : 'sr-only'}>{t('members')}</legend>
          {members.map(({ key, member, named }, index) => (
            <div
              key={key}
              role="group"
              aria-label={t('memberNumber', { number: index + 1 })}
              className={fromReview
                ? 'flex min-w-0 flex-col gap-3 rounded-xl border border-border/70 p-3'
                : 'flex flex-col gap-2'}
            >
              <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                <span>{t('memberNumber', { number: index + 1 })}</span>
                {!fromReview && index === ownerIndex && <span className="text-primary">{t('owner')}</span>}
                {fromReview && member.role === 'devils_advocate' && (
                  <span className="rounded-md bg-surface px-2 py-1 text-sm text-text-secondary">{t('devilsAdvocate')}</span>
                )}
                {fromReview && removeControl(key, index)}
              </div>
              <div className={fromReview ? 'grid min-w-0 gap-3' : 'grid min-w-0 gap-2 sm:grid-cols-2'}>
                <label className="block space-y-1">
                  <span>{t('memberName')}</span>
                  <input
                    className={field}
                    value={named ? member.displayName : ''}
                    placeholder={deliberating[index].displayName}
                    onChange={event => updateMember(key, { displayName: event.target.value })}
                  />
                </label>
                <ModelSelect
                  label={t('model')}
                  value={effective(member)}
                  models={models}
                  onChange={({ provider, model }) =>
                    updateMember(key, {
                      provider,
                      model,
                      ...(member.expert ? { expert: null } : {}),
                    })
                  }
                />
              </div>
              <div className={fromReview ? 'flex flex-wrap items-center justify-between gap-1' : 'flex flex-wrap items-center gap-1 sm:gap-3'}>
                <Button type="button" size="sm" variant="ghost" aria-expanded={advancedRow === key} aria-controls={`member-advanced-${key}`} onClick={() => setAdvancedRow(advancedRow === key ? null : key)}>{t('memberAdvanced')}</Button>
                <label className={fromReview
                  ? 'inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-md px-2 has-[:checked]:bg-surface has-[:checked]:font-medium max-md:min-h-11'
                  : 'inline-flex min-h-9 items-center gap-1.5'}>
                  <input
                    type="radio"
                    name={ownerName}
                    aria-label={t('makeOwner', { name: deliberating[index].displayName })}
                    checked={index === ownerIndex}
                    onChange={() => setOwnerKey(key)}
                  />
                  {t('owner')}
                </label>
                {!fromReview && removeControl(key, index)}
                {!fromReview && member.role === 'devils_advocate' && (
                  <span className="text-sm text-text-secondary">{t('devilsAdvocate')}</span>
                )}
              </div>
              {advancedRow === key && <div id={`member-advanced-${key}`} className="grid w-full gap-2 rounded-lg bg-muted p-3">
                <label className="block space-y-1"><span>{t('systemPrompt')}</span><textarea rows={3} className={field} maxLength={4000} value={member.systemPrompt ?? ''} onChange={event => updateMember(key, {systemPrompt: event.target.value || undefined})} /></label>
              </div>}
            </div>
          ))}
          <Button
            variant={fromReview ? 'outline' : 'secondary'}
            type="button"
            className={fromReview ? 'col-span-full min-h-9 max-md:min-h-11' : 'max-md:min-h-11'}
            disabled={members.length >= MAX_DELIBERATING_MEMBERS}
            onClick={() => {
              const key = nextMember.current++
              setMembers(rows => [...rows, memberRow(key, models[0] ?? NO_MODEL)])
            }}
          >
            {fromReview && <Plus aria-hidden="true" />}{t('addMember')}
          </Button>
          <label
            className={fromReview ? 'col-span-full flex min-h-9 items-center gap-2 max-md:min-h-11' : 'flex min-h-11 items-center gap-2'}
            data-testid="group-chat-create-recorder"
          >
            <input
              type="checkbox"
              checked={useRecorder}
              onChange={event => setUseRecorder(event.target.checked)}
            />
            {t('useRecorder')}
          </label>
          {crossesProviders && (
            <label className={fromReview ? 'col-span-full flex min-h-11 items-center gap-2' : 'flex min-h-11 items-center gap-2'}>
              <input
                type="checkbox"
                checked={multiple}
                onChange={event => setMultiple(event.target.checked)}
              />
              {t('confirmMultipleProviders')}
            </label>
          )}
        </fieldset>

        <details className={fromReview ? 'space-y-3 border-t border-border/70 pt-2' : 'space-y-3'}>
          <summary className="cursor-pointer select-none py-2">{t('advancedSettings')}</summary>
          <fieldset className="space-y-3" disabled={inputLocked}>
            {members.map(({ key, member, expertLabel }, index) => (
              <div key={key} className="space-y-2">
                <p className="px-1 font-medium">{deliberating[index].displayName}</p>
                <GroupMemberModeSelect
                  value={member.workMode}
                  officeAvailable={client?.supportsExperimental?.('groupChatOfficeReadV1') === true}
                  onChange={workMode => {
                    if (workMode === 'kworker') setExpertEditor(null)
                    updateMember(key, {
                      workMode,
                      ...(workMode === 'kworker' ? { expert: null } : {}),
                    })
                  }}
                />
                {member.expert && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 break-words text-sm text-text-secondary">
                      {t('expertSelected', {
                        title: expertLabel ?? member.expert.id,
                        version: member.expert.version,
                      })}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="max-md:min-h-11"
                      onClick={() => updateMember(key, { expert: null })}
                    >
                      {t('removeExpert')}
                    </Button>
                  </div>
                )}
                {expertTarget && member.workMode === 'kcoder' && !inputLocked && (
                  <GroupMemberExpertPicker
                    target={expertTarget}
                    models={models}
                    expanded={expertEditor === key}
                    onExpandedChange={expanded => setExpertEditor(expanded ? key : null)}
                    onSelect={saved => {
                      const model = saved.definition.modelSelection
                      if (model.kind !== 'explicit') return
                      updateMember(
                        key,
                        {
                          provider: model.provider,
                          model: model.model,
                          expert: {
                            id: saved.definition.id,
                            version: saved.version,
                            definitionSha256: saved.definitionSha256,
                          },
                        },
                        saved.definition.title
                      )
                    }}
                  />
                )}
              </div>
            ))}
            {useRecorder && (
              <ModelSelect
                label={t('recorderModel')}
                value={recorder}
                models={models}
                onChange={setRecorderChoice}
              />
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block space-y-1">
                <span>{t('totalTokens')}</span>
                <input
                  type="number"
                  min={1}
                  placeholder={t('unlimited')}
                  className={field}
                  value={tokens}
                  onChange={event => setTokens(event.target.value)}
                />
              </label>
              <label className="block space-y-1">
                <span>{t('discussionMessages')}</span>
                <input
                  type="number"
                  min={1}
                  placeholder={t('unlimited')}
                  className={field}
                  value={discussion}
                  onChange={event => setDiscussion(event.target.value)}
                />
              </label>
            </div>
            {(webAvailable || initial?.webEnabled) && (
              <div className="space-y-1">
                <label className="flex min-h-11 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={web}
                    disabled={inputLocked || !webAvailable}
                    aria-describedby={webDescription}
                    onChange={event => setWeb(event.target.checked)}
                  />
                  {t('allowRoomWeb')}
                </label>
                <p id={webDescription} className="text-text-secondary">
                  {t('allowRoomWebDescription')}
                </p>
              </div>
            )}
          </fieldset>
        </details>

        <div aria-live="polite" className="space-y-2 text-text-secondary">
          {!pending && failed?.client === client
            ? <p>{t(failed.label)}</p>
            : attempt && !pending && <p>{t('creationUnconfirmed')}</p>}
          {!client && <p>{t('connectionUnavailable')}</p>}
          {client && !attempt && models.length === 0 && (
            <p>
              {t(
                modelStatus === 'loading'
                  ? 'modelLoading'
                  : modelStatus === 'error'
                    ? 'modelError'
                    : 'noModels'
              )}
            </p>
          )}
          {validation && validation.errors.length > 0 && (
            <>
              <p>{t('validationNeedsChanges')}</p>
              {[...validation.errors, ...validation.warnings].map((issue, index) => (
                <p
                  key={`${issue.code}-${index}`}
                  className={index < validation.errors.length ? 'text-destructive' : undefined}
                >
                  {issue.memberIndex != null && <span>{issueOwner(issue.memberIndex)} </span>}
                  {t(`issue.${issue.code}`)}
                </p>
              ))}
            </>
          )}
        </div>

        </div>
        <div className={fromReview
          ? 'flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-2 border-t border-text-primary/10 bg-surface/50 px-4 py-3 sm:px-5'
          : 'flex shrink-0 flex-wrap justify-end gap-2 border-t border-border bg-popover pt-3'}>
          {fromReview && (
            <span className="mr-auto text-sm text-text-secondary">
              {t('topicComposer.roster', { count: roster.members.length })}
            </span>
          )}
          <Button
            variant="ghost"
            size={fromReview ? 'sm' : 'default'}
            type="button"
            className="max-md:min-h-11"
            disabled={pending}
            onClick={onClose}
          >
            {t('close')}
          </Button>
          <Button
            type="submit"
            size={fromReview ? 'sm' : 'default'}
            className="max-md:min-h-11"
            disabled={!client || pending || (!attempt && !hasDraft)}
          >
            {pending ? t('creating') : t(attempt ? 'checkCreation' : 'create')}
          </Button>
        </div>
      </form>
  )

  if (fromReview) {
    return (
      <ToolbarDialog
        icon={Users}
        title={t('review.action')}
        subtitle={charter?.goal}
        testId="group-chat-create"
        pending={pending}
        onClose={onClose}
        closeLabel={t('close')}
        wide
        bodyClassName="flex min-h-0 flex-col overflow-hidden p-0 sm:px-0"
      >
        {editor}
      </ToolbarDialog>
    )
  }
  return (
    <ModalDialog
      title={t('createTitle')}
      testId="group-chat-create"
      pending={pending}
      onClose={onClose}
      closeLabel={t('close')}
      hideHeader
      className="flex flex-col overflow-hidden"
    >
      {editor}
    </ModalDialog>
  )
}
