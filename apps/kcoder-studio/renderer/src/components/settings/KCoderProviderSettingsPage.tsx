import { useSettingsSearch } from './settingsNavigation'
import { currentHostServer } from '@/features/runtime-target/currentHostTarget'
import { gatewayServerLabel } from '@/kcoder/gatewayServerLabel'
import { Checkbox } from '@/components/ui/checkbox'
import { WorkbenchContext } from '@/features/workbench/useWorkbench'
import {
  Box,
  Code,
  Cuboid,
  FileBadge,
  FileCode,
  FileSliders,
  HeartPulse,
  IdCardLanyard,
  Info,
  KeyRound,
  KeySquare,
  Link,
  ListEnd,
  Lock,
  PlugZap,
  RefreshCw,
  Ruler,
  ScanText,
  Server,
  Star,
  User,
  UserRoundCog,
  Plus,
  Trash2,
} from 'lucide-react'
import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { DisclosureSection } from '@/components/ui/disclosure-section'
import { ActionMenu } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import { fetchGatewayServers, type GatewayServer } from '@/kcoder/gatewayRpc'
import {
  applyProviderSettings,
  probeProviderSettings,
  clearProviderUserOverride,
  type ProviderProbeResult,
  deleteProviderSettings,
  readProviderSettings,
  readProviderTemplates,
  type ProviderTemplate,
  saveProviderSettings,
  type ProviderDraft,
  type ProviderSettings,
  type ProviderProfile,
} from '@/kcoder/providerSettings'
import {
  DEFAULT_PROVIDER_CONTEXT_WINDOW_TOKENS,
  DEFAULT_PROVIDER_MAX_OUTPUT_TOKENS,
  DEFAULT_PROVIDER_MODEL_CAPABILITIES,
} from '../../../../shared/providerModelDefaults'
import { LOCAL_MODEL_SETTINGS_CHANGED_EVENT } from '@/features/model-settings/localModelSettings'
import { providerProbeErrorKey, providerSaveErrorKey, providerSaveOutcomeUnknown } from '@/kcoder/providerValidationErrors'
import { isPlaintextRemoteEndpoint } from '@/lib/endpoint-security'
import { navigateTo } from '@/lib/navigation'

import { NativeModelPolicyWorkspace } from '@/features/model-policies/NativeModelPolicyWorkspace'
import { ProviderEffectiveConfiguration } from './ProviderEffectiveConfiguration'
import { ConfigTemplatesSection } from './ConfigTemplatesSection'
import { ProviderConfigurationSources } from './ProviderConfigurationSources'
import { hasFileOverrides } from './providerSourceMetadata'
import {
  IconSelect,
  InfoBox,
  InputWithIcon,
  ModelMark,
  PasswordInput,
  SectionHeader,
  SettingsPage,
  SettingsPageHeader,
  StatusChip,
} from './settings-ui'
import { RuntimeTargetConfirmDialog } from './RuntimeTargetConfirmDialog'
import { LocalModelsSection } from './LocalModelsSection'
import { ProviderModelDiscovery } from './ProviderModelDiscovery'
import { ProviderConnectionStatus } from './ProviderConnectionStatus'
import { StableLabel } from '@/components/ui/stable-content'

type ProviderEditorDraft = Omit<ProviderDraft, 'contextWindowTokens' | 'maxOutputTokens'> & {
  contextWindowTokens: number | null
  maxOutputTokens: number | null
}

const emptyDraft = (revision?: string): ProviderEditorDraft => ({
  ...(revision ? { expectedRevision: revision } : {}),
  id: '',
  apiFormat: 'openai_chat_completions',
  endpoint: '',
  model: '',
  contextWindowTokens: DEFAULT_PROVIDER_CONTEXT_WINDOW_TOKENS,
  maxOutputTokens: DEFAULT_PROVIDER_MAX_OUTPUT_TOKENS,
  apiKey: '',
  authentication: { mode: 'api_key' },
  makeDefault: false,
})

interface SaveFeedback {
  context: string
  model: string
  application: string
  phase: 'checking' | 'passed' | 'failed' | 'unconfirmed'
  issue?: string
  hasProbeResult?: boolean
}

function connectionId(endpoint: string, profiles: ProviderProfile[]) {
  let base = 'custom-api'
  try {
    base = `api-${new URL(endpoint).hostname.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 96)}`
  } catch {
    /* Endpoint validation still runs before saving. */
  }
  let candidate = base
  for (let suffix = 2; profiles.some(profile => profile.id === candidate); suffix++)
    candidate = `${base}-${suffix}`
  return candidate
}

function providerTargetScope(server?: GatewayServer): string {
  if (!server) return ''
  return JSON.stringify([
    server.id,
    server.transport,
    server.host,
    server.port,
    server.user,
    server.command,
    server.workspacePath,
    server.profile,
    server.settingsFile,
    server.security?.identity.mode,
    server.authorityId,
    server.accountIdentity?.principalId,
  ])
}

export function KCoderProviderSettingsPage() {
  const { t } = useTranslation('common')
  const { t: policyT } = useTranslation('localRuntime')
  const workbench = useContext(WorkbenchContext)
  const [servers, setServers] = useState<GatewayServer[]>([])
  const [identityReady, setIdentityReady] = useState(false)
  const requestedTarget = new URLSearchParams(useSettingsSearch()).get('target')
  const [serverId, setServerId] = useState('')
  const [settings, setSettings] = useState<ProviderSettings | null>(null)
  const taskScope =
    workbench?.state.currentRuntimeTask?.deviceId === serverId
      ? workbench.state.currentRuntimeTask.taskId
      : undefined
  const [extraBodyText, setExtraBodyText] = useState('')
  const [draft, setDraft] = useState<ProviderEditorDraft>(emptyDraft)
  const [draftMode, setDraftMode] = useState<'new-api' | 'new-model' | 'edit'>('new-api')
  const [editorOpen, setEditorOpen] = useState(false)
  const editorRef = useRef<HTMLFormElement>(null)
  const [templateState, setTemplateState] = useState<{
    serverId: string
    templates: ProviderTemplate[]
    error: boolean
    supportsAuthenticationPolicy: boolean
    supportsOllamaContextProbe: boolean
  } | null>(null)
  const templates = templateState?.serverId === serverId ? templateState.templates : []
  const templateError = templateState?.serverId === serverId && templateState.error
  const supportsAuthenticationPolicy =
    templateState?.serverId === serverId && templateState.supportsAuthenticationPolicy
  const supportsOllamaContextProbe =
    templateState?.serverId === serverId && templateState.supportsOllamaContextProbe
  const [templateRefresh, setTemplateRefresh] = useState(0)
  const [scopeVersion, setScopeVersion] = useState(0)
  const [busy, setBusy] = useState(false)
  const [testingModel, setTestingModel] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveFeedback, setSaveFeedback] = useState<SaveFeedback | null>(null)
  const [probeState, setProbeState] = useState<{
    result: ProviderProbeResult
    context: string
    checkOllamaContextWindow: boolean
  } | null>(null)
  const probeContext = JSON.stringify([
    draft,
    extraBodyText,
    serverId,
    settings?.revision,
    taskScope,
  ])
  const probeResult = probeState?.context === probeContext ? probeState.result : null
  const isOllamaContextCheck = Boolean(
    probeResult &&
      (probeState?.checkOllamaContextWindow || probeResult.ollamaContextWindow != null)
  )
  const [saveRecovery, setSaveRecovery] = useState<'read' | 'review' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [plaintextConfirmation, setPlaintextConfirmation] = useState<string | null>(null)
  const generation = useRef(0)
  const [deleting, setDeleting] = useState<ProviderProfile | null>(null)
  const [deleteKind, setDeleteKind] = useState<'provider' | 'model'>('provider')
  const [replacement, setReplacement] = useState('')
  const [removeCredentials, setRemoveCredentials] = useState(false)
  const deleteTrigger = useRef<HTMLButtonElement | null>(null)
  const label = (name: string, options?: Record<string, string | number>) =>
    name.startsWith('reasoningPolicy')
      ? policyT(`providerSettings.${name}`, options)
      : t(`providerSettings.${name}`, options)
  const target = identityReady ? servers.find(server => server.id === serverId) : undefined
  const accountName = target?.accountIdentity?.username
  const accountStatus = !target
    ? label('identityUnavailable')
    : accountName
      ? accountName
      : target.security?.identity.mode === 'kcoder-account'
        ? label('identitySignedOut')
        : label('identityShared')
  const multiple = settings?.supportsMultipleModels === true
  const rowId = (profile: ProviderProfile) =>
    multiple
      ? `${encodeURIComponent(profile.id)}::${encodeURIComponent(profile.model)}`
      : profile.id
  const providerRows = Array.from(
    new Map(settings?.profiles.map(profile => [profile.id, profile])).values()
  )
  const deletionNeedsReplacement = Boolean(
    deleting &&
    (deleteKind === 'model'
      ? (deleting.isProviderDefault ?? deleting.isDefault)
      : settings?.profiles.some(profile => profile.id === deleting.id && profile.isDefault))
  )
  const replacementRows = deleting
    ? deleteKind === 'model'
      ? (settings?.profiles.filter(
          profile => profile.id === deleting.id && profile.model !== deleting.model
        ) ?? [])
      : providerRows.filter(profile => profile.canDelete && profile.id !== deleting.id)
    : []
  const revealEditor = () => {
    setEditorOpen(true)
    const owner = generation.current
    window.requestAnimationFrame(() => {
      if (owner !== generation.current) return
      editorRef.current?.scrollIntoView?.({ block: 'start' })
    })
  }
  const editProfile = (profile: ProviderProfile, addModel = false) => {
    if (saveRecovery === 'read') return
    revealEditor()
    setSaveFeedback(null)
    setSaveRecovery(null)
    setNotice(null)
    setExtraBodyText(addModel ? '' : JSON.stringify(profile.extraBody ?? {}, null, 2))
    setDraftMode(addModel ? 'new-model' : 'edit')
    setError(null)
    setDraft({
      ...(settings?.supportsOptimisticConcurrency ? { expectedRevision: settings.revision } : {}),
      id: profile.id,
      apiFormat: profile.apiFormat,
      ...(settings?.supportsChatProtocol ? { chatProtocol: profile.chatProtocol ?? 'auto' } : {}),
      ...(settings?.supportsModelReasoning
        ? { reasoningEffort: addModel ? 'default' : (profile.reasoningEffort ?? 'default') }
        : {}),
      ...(settings?.supportsModelReasoningPolicy && !addModel && profile.reasoningPolicy
        ? { reasoningPolicy: profile.reasoningPolicy }
        : {}),
      endpoint: profile.endpoint,
      model: addModel ? '' : profile.model,
      contextWindowTokens: addModel ? DEFAULT_PROVIDER_CONTEXT_WINDOW_TOKENS : profile.contextWindowTokens,
      maxOutputTokens: addModel ? DEFAULT_PROVIDER_MAX_OUTPUT_TOKENS : profile.maxOutputTokens,
      apiKey: '',
      authentication: profile.authentication ?? { mode: 'api_key' },
      capabilities: addModel ? undefined : profile.capabilities,
      makeDefault: addModel ? false : profile.isDefault,
      ...(multiple && !addModel && profile.model.trim() ? { originalModel: profile.model } : {}),
    })
  }

  useEffect(() => {
    let disposed = false
    void fetchGatewayServers()
      .then(items => {
        if (disposed) return
        setServers(items)
        setIdentityReady(true)
        setServerId(current =>
          requestedTarget !== null
            ? items.find(item => item.id === requestedTarget)?.id ?? ''
            : items.some(item => item.id === current) ? current : currentHostServer(items)?.id ?? ''
        )
      })
      .catch(() => {
        if (!disposed) setError(t('providerSettings.loadFailed'))
      })
    return () => {
      disposed = true
    }
  }, [t, requestedTarget])

  useEffect(() => {
    const changed = () => {
      const current = ++generation.current
      const oldScope = providerTargetScope(servers.find(server => server.id === serverId))
      setIdentityReady(false)
      setSaveFeedback(null)
      setProbeState(null)
      setTestingModel(null)
      // Quarantine the previous account's draft before awaiting identity discovery.
      setSettings(null)
      setDraft(emptyDraft())
      setExtraBodyText('')
      setDraftMode('new-api')
      setTemplateState(null)
      setDeleting(null)
      setPlaintextConfirmation(null)
      setNotice(null)
      setError(null)
      setBusy(true)
      setSaving(false)
      setScopeVersion(value => value + 1)
      void (async () => {
        try {
          // Quarantine remains synchronous; obsolete discoveries never start HTTP.
          await Promise.resolve()
          if (current !== generation.current) return
          const items = await fetchGatewayServers()
          if (current !== generation.current) return
          const selected = items.find(server => server.id === serverId)
          setServers(items)
          setIdentityReady(true)
          setSaveRecovery(null)
          if (!selected) {
            setServerId(requestedTarget !== null ? '' : currentHostServer(items)?.id ?? '')
            return
          }
          const sameScope = oldScope !== '' && oldScope === providerTargetScope(selected)
          const next = await (taskScope
            ? readProviderSettings(serverId, taskScope)
            : readProviderSettings(serverId))
          if (current !== generation.current) return
          setSettings(next)
          if (sameScope) {
            setDraft(draft)
            setExtraBodyText(extraBodyText)
            setDraftMode(draftMode)
            setSaveRecovery(saving ? 'review' : saveRecovery)
          } else {
            setDraft(emptyDraft(next.supportsOptimisticConcurrency ? next.revision : undefined))
          }
          setTemplateRefresh(value => value + 1)
        } catch {
          if (current === generation.current) setError(t('providerSettings.loadFailed'))
        } finally {
          if (current === generation.current) setBusy(false)
        }
      })()
    }
    window.addEventListener('kcoder:servers-changed', changed)
    return () => window.removeEventListener('kcoder:servers-changed', changed)
  }, [serverId, servers, draft, draftMode, extraBodyText, saving, saveRecovery, taskScope, t, requestedTarget])

  const refresh = useCallback(async (testConnections = false) => {
    if (!serverId) return
    const current = ++generation.current
    setBusy(true)
    setSaving(false)
    setSaveFeedback(null)
    setProbeState(null)
    setTestingModel(null)
    setError(null)
    try {
      const next = await (taskScope
        ? readProviderSettings(serverId, taskScope)
        : readProviderSettings(serverId))
      if (current === generation.current) {
        setSettings(next)
        setSaveRecovery(value => (value ? 'review' : null))
        // Refreshing the list must not rebase an existing unsaved draft.
        setDraft(value =>
          next.supportsOptimisticConcurrency &&
          !value.expectedRevision &&
          !value.id &&
          !value.model &&
          !value.endpoint
            ? { ...value, expectedRevision: next.revision }
            : value
        )
        if (testConnections && next.supportsConnectivityProbe && next.revision) {
          for (const profile of next.profiles) {
            if (current !== generation.current) return
            setTestingModel(JSON.stringify([profile.id, profile.model]))
            try {
              await probeProviderSettings(serverId, profile, next.revision,
                taskScope && next.supportsRuntimeScope ? taskScope : undefined, { connectivityOnly: true })
            } catch (failure) {
              if (current !== generation.current) return
              const errorKey = providerProbeErrorKey(failure)
              setError(t(errorKey))
              if (errorKey === 'providerSettings.probe_changed') break
            }
          }
          if (current !== generation.current) return
          const checked = await (taskScope ? readProviderSettings(serverId, taskScope) : readProviderSettings(serverId))
          if (current === generation.current) setSettings(checked)
        }
      }
    } catch {
      if (current === generation.current) setError(t('providerSettings.loadFailed'))
    } finally {
      if (current === generation.current) {
        setBusy(false)
        setTestingModel(null)
      }
    }
  }, [serverId, taskScope, t])

  useEffect(() => {
    let disposed = false
    if (serverId) {
      void readProviderTemplates(serverId)
        .then(result => {
          if (!disposed)
            setTemplateState({
              serverId,
              templates: result.templates,
              error: false,
              supportsAuthenticationPolicy: result.supportsAuthenticationPolicy === true,
              supportsOllamaContextProbe: result.supportsOllamaContextProbe === true,
            })
        })
        .catch(() => {
          if (!disposed)
            setTemplateState({
              serverId,
              templates: [],
              error: true,
              supportsAuthenticationPolicy: false,
              supportsOllamaContextProbe: false,
            })
        })
    }
    return () => {
      disposed = true
    }
  }, [serverId, templateRefresh, scopeVersion])

  useEffect(() => {
    const timer = window.setTimeout(() => void refresh(), 0)
    return () => {
      window.clearTimeout(timer)
      generation.current += 1
    }
  }, [refresh])

  const testSaved = async (
    profile: ProviderProfile,
    snapshot: ProviderSettings,
    mode: 'manual' | 'after-save' | 'window' = 'manual'
  ) => {
    if (!snapshot.revision || !snapshot.supportsIndependentProbe) return
    const checkOllamaContextWindow = mode === 'window'
    if (mode !== 'after-save') setSaveFeedback(null)
    const issue = (message: string) => {
      if (mode === 'after-save') {
        setSaveFeedback(value => value && ({ ...value, phase: 'unconfirmed', issue: message }))
      } else {
        setError(message)
      }
    }
    const current = generation.current
    setBusy(true)
    setTestingModel(JSON.stringify([profile.id, profile.model]))
    setProbeState(null)
    setError(null)
    try {
      const scopedTaskId = taskScope && snapshot.supportsRuntimeScope ? taskScope : undefined
      const result = await (checkOllamaContextWindow
        ? probeProviderSettings(
            serverId,
            profile,
            snapshot.revision,
            scopedTaskId,
            { checkOllamaContextWindow: true }
          )
        : scopedTaskId
          ? probeProviderSettings(serverId, profile, snapshot.revision, scopedTaskId)
          : probeProviderSettings(serverId, profile, snapshot.revision))
      if (current !== generation.current) return
      if (
        result.revision !== snapshot.revision ||
        result.provider !== profile.id ||
        result.model !== profile.model ||
        (profile.nextTurnConfiguration &&
          result.configurationRevision !== profile.nextTurnConfiguration.revision)
      ) {
        issue(label('probe_changed'))
        return
      }
      if (mode === 'after-save') {
        setSaveFeedback(value => value && ({
          ...value,
          phase: result.success ? 'passed' : 'failed',
          hasProbeResult: true,
          issue: result.success ? undefined : label(`probe_${result.errorType ?? 'response'}`),
        }))
      } else {
        setProbeState({ result, checkOllamaContextWindow, context: probeContext })
      }
      if (!checkOllamaContextWindow) {
        setSettings(value => value && value.revision === snapshot.revision ? {
          ...value,
          profiles: value.profiles.map(row => row.id === profile.id && row.model === profile.model
            ? { ...row, connectionCheck: result } : row),
        } : value)
      }
    } catch (failure) {
      if (current === generation.current) issue(t(providerProbeErrorKey(failure)))
    } finally {
      if (current === generation.current) {
        setBusy(false)
        setTestingModel(null)
      }
    }
  }

  const clearOverride = async (field: string) => {
    if (busy || !settings?.revision) return
    const current = generation.current
    setBusy(true)
    setSaveFeedback(null)
    setError(null)
    try {
      const next = await (taskScope && settings.supportsRuntimeScope
        ? clearProviderUserOverride(serverId, field, settings.revision, taskScope)
        : clearProviderUserOverride(serverId, field, settings.revision))
      if (current !== generation.current) return
      setSettings(next)
      setDraft(value => ({ ...value, expectedRevision: next.savedRevision ?? next.revision }))
      setNotice(label('overrideCleared'))
      window.dispatchEvent(new CustomEvent(LOCAL_MODEL_SETTINGS_CHANGED_EVENT))
    } catch (failure) {
      if (current === generation.current) setError(t(providerSaveErrorKey(failure)))
    } finally {
      if (current === generation.current) setBusy(false)
    }
  }

  const save = async (approvedEndpoint?: string) => {
    if (busy || !serverId || !settings || saveRecovery) return
    if (settings.supportsOptimisticConcurrency && !draft.expectedRevision) {
      setError(label('validation_changed'))
      return
    }
    if (!multiple && (draftMode === 'new-model' || draft.originalModel !== undefined)) {
      setError(label('multipleModelsUnsupported'))
      return
    }
    const submittedDraft: ProviderDraft = {
      ...draft,
      id: draftMode === 'new-api' && !draft.id.trim() ? connectionId(draft.endpoint, settings.profiles) : draft.id,
      contextWindowTokens: draft.contextWindowTokens ?? DEFAULT_PROVIDER_CONTEXT_WINDOW_TOKENS,
      maxOutputTokens: draft.maxOutputTokens ?? DEFAULT_PROVIDER_MAX_OUTPUT_TOKENS,
    }
    if (
      draftMode === 'new-api' &&
      settings.profiles.some(profile => profile.id === submittedDraft.id.trim())
    ) {
      setError(label(multiple ? 'existingApi' : 'multipleModelsUnsupported'))
      return
    }
    if (
      multiple &&
      settings.profiles.some(
        profile =>
          profile.id === draft.id.trim() &&
          profile.model === draft.model.trim() &&
          (draftMode === 'new-model' ||
            (draftMode === 'edit' && draft.originalModel !== profile.model))
      )
    ) {
      setError(label('existingModel'))
      return
    }
    if (isPlaintextRemoteEndpoint(draft.endpoint) && approvedEndpoint !== draft.endpoint.trim()) {
      setPlaintextConfirmation(draft.endpoint.trim())
      return
    }
    if (!draft.model.trim()) {
      setError(t('providerSettings.modelRequired'))
      document.querySelector<HTMLInputElement>('[data-testid="provider-model"]')?.focus()
      return
    }
    if (
      !Number.isSafeInteger(submittedDraft.contextWindowTokens) ||
      !Number.isSafeInteger(submittedDraft.maxOutputTokens) ||
      submittedDraft.contextWindowTokens < 1024 ||
      submittedDraft.contextWindowTokens > 100_000_000 ||
      submittedDraft.maxOutputTokens <= 0 ||
      submittedDraft.maxOutputTokens >= submittedDraft.contextWindowTokens
    ) {
      setError(label('limitsInvalid'))
      return
    }
    let extraBody: Record<string, unknown> | undefined
    if (settings.supportsModelExtraBody) {
      try {
        const parsed: unknown = JSON.parse(extraBodyText.trim() || '{}')
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
        if (new TextEncoder().encode(JSON.stringify(parsed)).length > 65536) throw new Error()
        extraBody = parsed as Record<string, unknown>
      } catch {
        setError(label('extraBodyInvalid'))
        return
      }
    }
    const reservedField = [
      'model',
      'messages',
      'input',
      'system',
      'instructions',
      'tools',
      'stream',
    ].find(field => extraBody && Object.prototype.hasOwnProperty.call(extraBody, field))
    if (reservedField) {
      setError(t('providerSettings.extraBodyReserved', { field: reservedField }))
      window.requestAnimationFrame(() => {
        const input = document.querySelector<HTMLTextAreaElement>(
          '[data-testid="provider-extra-body"]'
        )
        input?.focus()
        input?.scrollIntoView({ block: 'center' })
      })
      return
    }
    const current = generation.current
    setBusy(true)
    setSaving(true)
    setSaveFeedback(null)
    setProbeState(null)
    setError(null)
    setNotice(null)
    try {
      const next = await saveProviderSettings(
        serverId,
        settings.supportsModelCapabilities
          ? {
              ...submittedDraft,
              ...(taskScope && settings.supportsRuntimeScope ? { runtimeTaskId: taskScope } : {}),
              ...(settings.supportsIndependentProbe ? { validateConnection: false } : {}),
              ...(extraBody ? { extraBody } : {}),
              capabilities: draft.capabilities ?? DEFAULT_PROVIDER_MODEL_CAPABILITIES,
            }
          : {
              ...submittedDraft,
              ...(taskScope && settings.supportsRuntimeScope ? { runtimeTaskId: taskScope } : {}),
              ...(settings.supportsIndependentProbe ? { validateConnection: false } : {}),
              ...(extraBody ? { extraBody } : {}),
            }
      )
      if (current !== generation.current) return
      setSettings(next)
      setDraftMode('edit')
      const savedDraft: ProviderDraft = {
        ...submittedDraft,
        apiKey: '',
        ...(next.supportsOptimisticConcurrency ? { expectedRevision: next.savedRevision } : {}),
        ...(next.supportsMultipleModels ? { originalModel: draft.model.trim() } : {}),
      }
      setDraft(savedDraft)
      const savedProfile = next.profiles.find(
        profile => profile.id === submittedDraft.id.trim() && profile.model === draft.model.trim()
      )
      const feedback: SaveFeedback = {
        context: JSON.stringify([savedDraft, extraBodyText, serverId, next.revision, taskScope]),
        model: savedDraft.model.trim(),
        application: label(
          savedProfile?.availableInCurrentConfig === false
            ? 'savedUnavailable'
            : hasFileOverrides(savedProfile)
              ? 'savedWithOverrides'
              : next.supportsTurnModelReload
                ? 'savedForNextTurn'
                : next.supportsNewSessionReload
                  ? 'savedForNewSessions'
                  : 'saved'
        ),
        phase: 'passed',
      }
      setSaving(false)
      if (!settings.supportsIndependentProbe) {
        // Earlier targets validate the submitted model before committing it.
        setSaveFeedback(feedback)
      } else if (!next.supportsIndependentProbe || !next.savedRevision || next.savedRevision !== next.revision) {
        setSaveFeedback({ ...feedback, phase: 'unconfirmed', issue: label('probe_changed') })
      } else if (!savedProfile || savedProfile.availableInCurrentConfig === false) {
        setSaveFeedback({ ...feedback, phase: 'unconfirmed', issue: label('probe_configuration') })
      } else {
        setSaveFeedback({ ...feedback, phase: 'checking' })
        await testSaved(savedProfile, next, 'after-save')
      }
    } catch (failure) {
      // Never echo a failed request that may contain an API key.
      if (current === generation.current) {
        if (providerSaveOutcomeUnknown(failure)) {
          setSaveRecovery('read')
          setError(null)
        } else setError(t(providerSaveErrorKey(failure)))
      }
    } finally {
      if (current === generation.current) {
        setBusy(false)
        setSaving(false)
      }
    }
  }

  const apply = async () => {
    if (busy || !serverId) return
    const current = generation.current
    setBusy(true)
    setSaveFeedback(null)
    setError(null)
    setNotice(null)
    try {
      const result = await applyProviderSettings(serverId)
      if (current !== generation.current) return
      if (!result.restarted) throw new Error(t('providerSettings.applyBlocked'))
      const reloaded = await (taskScope
        ? readProviderSettings(serverId, taskScope)
        : readProviderSettings(serverId))
      if (current !== generation.current) return
      setSettings(reloaded)
      window.dispatchEvent(new CustomEvent(LOCAL_MODEL_SETTINGS_CHANGED_EVENT))
      if (reloaded.restartRequired) setError(t('providerSettings.overridden'))
      else setNotice(t('providerSettings.applied'))
    } catch {
      if (current === generation.current) setError(t('providerSettings.applyBlocked'))
    } finally {
      if (current === generation.current) setBusy(false)
    }
  }

  const closeDeletion = () => {
    if (busy) return
    setDeleting(null)
    deleteTrigger.current?.focus()
  }
  const remove = async () => {
    if (busy || !serverId || !deleting) return
    if (deleteKind === 'model' && (!multiple || replacementRows.length === 0)) return
    const current = generation.current
    setBusy(true)
    setSaveFeedback(null)
    setError(null)
    setNotice(null)
    try {
      const next = await deleteProviderSettings(serverId, deleting.id, {
        ...(deleteKind === 'model'
          ? {
              model: deleting.model,
              ...(deletionNeedsReplacement && replacement ? { replacementModel: replacement } : {}),
            }
          : deletionNeedsReplacement && replacement
            ? { replacementProvider: replacement }
            : {}),
        removeCredentials: deleteKind === 'model' ? false : removeCredentials,
      })
      if (current !== generation.current) return
      setSettings(next)
      setDraft(value =>
        value.id === deleting.id
          ? emptyDraft(next.supportsOptimisticConcurrency ? next.revision : undefined)
          : value
      )
      if (draft.id === deleting.id) {
        setDraftMode('new-api')
        setExtraBodyText('')
      }
      setDeleting(null)
      const nextDefault = next.profiles.find(profile =>
        deleteKind === 'model'
          ? profile.id === deleting.id && profile.isProviderDefault
          : profile.isDefault
      )
      const defaultNotice = nextDefault
        ? `${label('defaultAfterDelete')} ${nextDefault.id} · ${nextDefault.model}`
        : next.profiles.length === 0
          ? label('emptyAfterDelete')
          : ''
      setNotice(
        next.warning
          ? label('credentialCleanupFailed')
          : `${label(next.supportsTurnModelReload ? 'deletedForNextTurn' : next.supportsNewSessionReload ? 'deletedForNewSessions' : deleteKind === 'model' ? 'modelDeleted' : 'deleted')} ${defaultNotice}`
      )
      window.requestAnimationFrame(() => {
        if (current === generation.current)
          document.querySelector<HTMLButtonElement>('[data-testid="provider-new"]')?.focus()
      })
    } catch {
      if (current === generation.current) {
        setDeleting(null)
        setError(label('deleteFailed'))
        deleteTrigger.current?.focus()
      }
    } finally {
      if (current === generation.current) setBusy(false)
    }
  }
  const effectiveProfile =
    settings?.profiles.find(profile => profile.id === draft.id && profile.model === draft.model) ??
    settings?.profiles.find(profile => profile.isDefault)
  const feedback = saveFeedback?.context === probeContext ? saveFeedback : null
  const failedCheck = feedback?.phase === 'failed' || feedback?.phase === 'unconfirmed'
  const editorStatus = (
    <>
      {error && <div role="alert" className="text-sm text-destructive">{error}</div>}
      {saveRecovery && (
        <div role="status" data-testid="provider-save-recovery" className="text-sm text-muted-foreground">
          {label(saveRecovery === 'read' ? 'saveOutcomeUnknown' : 'recoveredStateReview')}
        </div>
      )}
      {feedback && (
        <div
          data-testid="provider-save-feedback"
          data-phase={feedback.phase}
          role={failedCheck ? 'alert' : 'status'}
          className="min-w-0 space-y-1 break-words text-sm"
        >
          <p data-testid={feedback.hasProbeResult ? 'provider-probe-result' : undefined}
            className={failedCheck ? 'text-destructive' : feedback.phase === 'passed' ? 'text-success' : 'text-muted-foreground'}>
            {label(`saveTest_${feedback.phase}`, { model: feedback.model })} {feedback.issue}
          </p>
          <p className="text-text-muted">{feedback.application}</p>
        </div>
      )}
    </>
  )
  return (
    <SettingsPage data-testid="kcoder-provider-settings-page" className="space-y-5">
      <SettingsPageHeader
        title={label('title')}
        description={label('description')}
        className="!mb-0 !border-0 !pb-0 [&_p]:max-w-none"
        actions={
          <IconSelect
            icon={<Server className="h-4 w-4" />}
            data-testid="provider-target"
            className="max-w-64 min-w-0"
            aria-label={label('target')}
            value={serverId}
            disabled={busy}
            onChange={event => {
              const nextServerId = event.currentTarget.value
              if (nextServerId === serverId) return
              generation.current += 1
              setSettings(null)
              setSaveRecovery(null)
              setDraft(emptyDraft())
              setExtraBodyText('')
              setDraftMode('new-api')
              setEditorOpen(false)
              setNotice(null)
              setDeleting(null)
              setServerId(nextServerId)
              if (requestedTarget !== null) {
                navigateTo(`/settings/model-settings?target=${encodeURIComponent(nextServerId)}`)
              }
            }}
          >
            {!serverId && <option value="" disabled>{label('identityUnavailable')}</option>}
            {servers.map(server => (
              <option key={server.id} value={server.id}>
                {gatewayServerLabel(server, t)}
              </option>
            ))}
          </IconSelect>
        }
      />
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          data-testid="provider-refresh"
          variant="outline"
          disabled={busy || !serverId}
          onClick={() => {
            setTemplateRefresh(value => value + 1)
            void refresh(true)
          }}
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          {label('refresh')}
        </Button>
        <Button
          data-testid="provider-new"
          disabled={busy || !settings || saveRecovery === 'read'}
          onClick={() => {
            setSaveRecovery(null)
            setDraft({
              ...emptyDraft(settings?.supportsOptimisticConcurrency ? settings.revision : undefined),
              makeDefault: settings?.profiles.length === 0,
            })
            setExtraBodyText('')
            setDraftMode('new-api')
            revealEditor()
            setSaveFeedback(null)
            setNotice(null)
            setError(null)
          }}
        >
          <Plus className="size-4" aria-hidden="true" />
          {label('addEntry')}
        </Button>
      </div>
      {settings?.restartRequired && !settings.supportsNewSessionReload && (
        <section
          data-testid="provider-pending-apply"
          aria-label={label('pendingApplyTitle')}
          className="studio-card-spacing space-y-2 rounded-lg border border-border bg-muted/40"
        >
          <h2 className="text-sm font-medium">{label('pendingApplyTitle')}</h2>
          <p className="text-sm text-muted-foreground">{label('pendingApply')}</p>
          <Button data-testid="provider-apply" disabled={busy} onClick={() => void apply()}>
            {label('apply')}
          </Button>
        </section>
      )}
      {!editorOpen && editorStatus}
      <DisclosureSection
        testId="provider-configured-models"
        title={label('configuredModels')}
        description={label('configuredModelsHelp')}
        icon={<Cuboid />}
        tone="neutral"
        defaultOpen
      >
        <div className="space-y-1 border-t border-border/60 pt-2">
          {settings?.profiles.map(profile => (
            <div
              key={JSON.stringify([profile.id, profile.model])}
              className="flex items-center gap-2"
            >
              <button
                type="button"
                data-testid={`provider-edit-${rowId(profile)}`}
                aria-pressed={
                  draftMode === 'edit' && draft.id === profile.id && draft.model === profile.model
                }
                className="flex min-w-0 flex-1 items-center justify-between gap-3 rounded-xl border border-transparent px-3 py-3 text-left text-sm transition-all hover:border-border/60 hover:bg-surface/60 aria-pressed:bg-surface/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                disabled={busy}
                onClick={() => editProfile(profile)}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <ModelMark label={profile.id} />
                  <span className="flex min-w-0 flex-col gap-1">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate font-medium">{profile.model || label('modelNotConfigured')}</span>
                      <ProviderConnectionStatus check={profile.connectionCheck}
                        testing={testingModel === JSON.stringify([profile.id, profile.model])} />
                    </span>
                    <span className="truncate text-xs text-text-secondary">{profile.id}</span>
                  </span>
                </span>
                <span className="flex max-w-[60%] flex-wrap items-center justify-end gap-1.5">
                  {profile.isDefault && (
                    <StatusChip variant="neutral">{label('targetDefault')}</StatusChip>
                  )}
                  {profile.executionReady === false && (
                    <StatusChip variant="neutral">{label('configurationRequired')}</StatusChip>
                  )}
                  {profile.isProviderDefault && (
                    <StatusChip variant="neutral">{label('providerDefault')}</StatusChip>
                  )}
                  {profile.authentication?.mode === 'none' ? (
                    <StatusChip variant="neutral">{label('authenticationNone')}</StatusChip>
                  ) : profile.apiKeyConfigured ? (
                    <StatusChip variant="neutral" title={label('keyConfiguredHelp')}>
                      {label('keyConfigured')}
                    </StatusChip>
                  ) : (
                    <StatusChip variant="neutral">{label('noKey')}</StatusChip>
                  )}
                </span>
              </button>
              {multiple && providerRows.find(item => item.id === profile.id) === profile && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="shrink-0"
                  disabled={busy || saveRecovery === 'read'}
                  data-testid={`provider-add-model-${profile.id}`}
                  onClick={() => editProfile(profile, true)}
                >
                  <Plus className="size-4" aria-hidden="true" />
                  {label('addModel')}
                </Button>
              )}
              <ActionMenu
                testId={`provider-actions-${rowId(profile)}`}
                ariaLabel={label('modelActions')}
                placement="bottom-end"
                disabled={busy}
                triggerClassName="flex size-7 shrink-0 items-center justify-center rounded-lg text-text-muted hover:bg-surface hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus max-md:size-11"
                items={[
                  ...(settings.supportsIndependentProbe
                    ? [
                        {
                          label: label('testConnection'),
                          icon: HeartPulse,
                          testId: `provider-test-${rowId(profile)}`,
                          disabled: !settings.revision,
                          onSelect: () => testSaved(profile, settings),
                        },
                      ]
                    : []),
                  ...(settings.supportsIndependentProbe &&
                  supportsOllamaContextProbe &&
                  profile.apiFormat === 'openai_chat_completions'
                    ? [
                        {
                          label: label('ollamaContextCheck'),
                          icon: Ruler,
                          testId: `provider-ollama-context-${rowId(profile)}`,
                          disabled: !settings.revision,
                          onSelect: () => testSaved(profile, settings, 'window'),
                        },
                      ]
                    : []),
                  ...(multiple && profile.canDelete
                    ? [
                        {
                          label: label('deleteModel'),
                          icon: Trash2,
                          testId: `provider-delete-model-${rowId(profile)}`,
                          danger: true,
                          disabled:
                            settings.profiles.filter(item => item.id === profile.id).length < 2,
                          onSelect: () => {
                            deleteTrigger.current =
                              Array.from(
                                document.querySelectorAll<HTMLButtonElement>('button[data-testid]')
                              ).find(
                                button =>
                                  button.dataset.testid === `provider-actions-${rowId(profile)}`
                              ) ?? null
                            setDeleteKind('model')
                            setDeleting(profile)
                            setReplacement('')
                            setRemoveCredentials(false)
                          },
                        },
                      ]
                    : []),
                  ...(profile.canDelete &&
                  providerRows.find(item => item.id === profile.id) === profile
                    ? [
                        {
                          label: label('delete'),
                          icon: Trash2,
                          testId: `provider-delete-${profile.id}`,
                          danger: true,
                          onSelect: () => {
                            deleteTrigger.current =
                              Array.from(
                                document.querySelectorAll<HTMLButtonElement>('button[data-testid]')
                              ).find(
                                button =>
                                  button.dataset.testid === `provider-actions-${rowId(profile)}`
                              ) ?? null
                            setReplacement('')
                            setRemoveCredentials(false)
                            setDeleteKind('provider')
                            setDeleting(profile)
                          },
                        },
                      ]
                    : []),
                ]}
              />
            </div>
          ))}
          {!settings && busy && (
            <p role="status" className="px-3 py-4 text-sm text-text-secondary">{t('common:common.loading')}</p>
          )}
          {settings?.profiles.length === 0 && (
            <p className="px-3 py-4 text-sm text-text-secondary">{label('emptyModels')}</p>
          )}
        </div>
      </DisclosureSection>
      <LocalModelsSection serverId={serverId} target={target} providerRevision={settings?.revision}
        onProviderSettingsChanged={next => {
          if (next.supportsNewSessionReload) window.dispatchEvent(new CustomEvent(LOCAL_MODEL_SETTINGS_CHANGED_EVENT))
          if (!busy) void refresh()
        }} />
      <DisclosureSection
        testId="provider-identity"
        title={label('identityLabel')}
        description={label('identityHelp')}
        icon={<User />}
        tone="neutral"
      >
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3" aria-live="polite">
          <StatusChip variant="neutral">{accountStatus}</StatusChip>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || !target}
            data-testid="provider-switch-account"
            onClick={() => navigateTo('/settings/kcoder-servers')}
          >
            <UserRoundCog aria-hidden="true" />
            {policyT('accounts.switch')}
          </Button>
        </div>
        {target && !accountName && target.security?.identity.mode !== 'kcoder-account' && (
          <p className="mb-4 text-sm text-text-secondary">{label('identitySharedHelp')}</p>
        )}
        <ProviderConfigurationSources
          profile={
            draftMode === 'edit'
              ? settings?.profiles.find(
                  profile =>
                    profile.id === draft.id &&
                    profile.model === (draft.originalModel ?? draft.model)
                )
              : undefined
          }
        />
        {settings?.supportsNewSessionReload && (
          <InfoBox
            data-testid="provider-session-reload"
            icon={<Info />}
            className="border border-focus/10 bg-accent-surface"
          >
            {label(
              settings.supportsTurnModelReload ? 'nextTurnReloadHelp' : 'newSessionReloadHelp'
            )}
          </InfoBox>
        )}
        {settings?.supportsIndependentProbe && (
          <p className="text-sm text-text-muted">{label('saveTestHelp')}</p>
        )}
      </DisclosureSection>
      {settings && (
        <DisclosureSection
          testId="provider-effective-details"
          title={label('effectiveDetails')}
          description={label('effectiveHelp')}
          icon={<FileBadge />}
          tone="neutral"
        >
          <ProviderEffectiveConfiguration
            settings={settings}
            profile={effectiveProfile}
            busy={busy}
            onEdit={
              effectiveProfile
                ? () => {
                    editProfile(effectiveProfile)
                    window.requestAnimationFrame(() => {
                      document
                        .querySelector<HTMLElement>('[data-testid="provider-form"]')
                        ?.scrollIntoView({ block: 'start' })
                      document
                        .querySelector<HTMLInputElement>('[data-testid="provider-model"]')
                        ?.focus({ preventScroll: true })
                    })
                  }
                : undefined
            }
            clear={field => void clearOverride(field)}
          />
        </DisclosureSection>
      )}
      <DisclosureSection
        testId="provider-configuration-details"
        title={label('configurationDetails')}
        description={label('configurationDetailsHelp')}
        icon={<FileSliders />}
        tone="neutral"
      >
        <ConfigTemplatesSection key={`${serverId}:${scopeVersion}`} serverId={serverId} />
        {target && (
          <NativeModelPolicyWorkspace
            key={`model-policies:${providerTargetScope(target)}`}
            target={{ serverId: target.id, workspacePath: target.workspacePath }}
          />
        )}
      </DisclosureSection>
      {plaintextConfirmation !== null && (
        <RuntimeTargetConfirmDialog
          testId="provider-plaintext-dialog"
          title={label('save')}
          description={t('providerSettings.plaintextEndpointConfirm', {
            endpoint: plaintextConfirmation,
          })}
          cancelLabel={label('cancel')}
          closeLabel={label('cancel')}
          confirmLabel={label('save')}
          onCancel={() => {
            setPlaintextConfirmation(null)
            setNotice(t('providerSettings.plaintextEndpointDeclined'))
          }}
          onConfirm={() => {
            const endpoint = plaintextConfirmation
            setPlaintextConfirmation(null)
            void save(endpoint)
          }}
        />
      )}
      {deleting && (
        <RuntimeTargetConfirmDialog
          testId="provider-delete-dialog"
          title={`${label(deleteKind === 'model' ? 'deleteModel' : 'delete')} ${deleting.id}${deleteKind === 'model' ? ` · ${deleting.model}` : ''}`}
          description={label(
            settings?.supportsTurnModelReload
              ? 'deleteForNextTurnDescription'
              : settings?.supportsNewSessionReload
                ? 'deleteForNewSessionsDescription'
                : deleteKind === 'model'
                  ? 'deleteModelDescription'
                  : 'deleteDescription'
          )}
          cancelLabel={label('cancel')}
          closeLabel={label('cancel')}
          confirmLabel={label('delete')}
          destructive
          pending={busy}
          onCancel={closeDeletion}
          onConfirm={() => void remove()}
        >
          {deletionNeedsReplacement && (
            <label className="block text-sm">
              {label(deleteKind === 'model' ? 'replacementModel' : 'replacement')}
              <IconSelect
                icon={<Link className="h-4 w-4" />}
                data-testid="provider-delete-replacement"
                value={replacement}
                disabled={busy}
                onChange={event => setReplacement(event.target.value)}
              >
                <option value="">
                  {label(replacementRows.length ? 'automaticReplacement' : 'emptyAfterDelete')}
                </option>
                {replacementRows.map(profile => (
                  <option
                    key={rowId(profile)}
                    value={deleteKind === 'model' ? profile.model : profile.id}
                  >
                    {profile.id} · {profile.model}
                  </option>
                ))}
              </IconSelect>
              {replacementRows.length === 0 && <p>{label('emptyAfterDelete')}</p>}
            </label>
          )}
          {deleteKind === 'provider' && (
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                data-testid="provider-delete-credentials"
                checked={removeCredentials}
                disabled={busy}
                onChange={event => setRemoveCredentials(event.target.checked)}
              />
              {label('removeCredentials')}
            </label>
          )}
        </RuntimeTargetConfirmDialog>
      )}
      <form
        data-testid="provider-form"
        ref={editorRef}
        hidden={!editorOpen}
        className="space-y-5 rounded-2xl border border-border/60 bg-surface/30 p-5"
        onSubmit={event => {
          event.preventDefault()
          void save()
        }}
      >
        <fieldset
          disabled={busy || !settings || saveRecovery === 'read'}
          className="min-w-0 space-y-4"
        >
          <SectionHeader
            icon={draftMode === 'new-api' ? <PlugZap /> : <Cuboid />}
            title={label(
              draftMode === 'new-model' ? 'addModel' : draftMode === 'edit' ? 'editModel' : 'add'
            )}
          />
          <div className="flex justify-end">
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              data-testid="provider-editor-close"
              onClick={() => {
                setEditorOpen(false)
                setDraft(value => ({ ...value, apiKey: '' }))
                document.querySelector<HTMLButtonElement>('[data-testid="provider-new"]')?.focus()
              }}
            >
              {label('closeEditor')}
            </Button>
          </div>
          {multiple && draftMode !== 'new-api' && (
            <p className="text-sm text-muted-foreground">{label('sharedConnection')}</p>
          )}
          <fieldset disabled={busy || !settings} className="grid gap-4 md:grid-cols-2">
            {templates.length > 0 && draftMode !== 'new-model' && (
              <label className="text-sm md:col-span-2">
                {label('template')}
                <IconSelect
                  icon={<FileCode className="h-4 w-4" />}
                  data-testid="provider-template"
                  aria-label={label('template')}
                  value=""
                  onChange={event => {
                    const template = templates.find(item => item.id === event.target.value)
                    if (template)
                      setDraft(value => ({
                        ...value,
                        id: value.id || template.id,
                        apiFormat: template.apiFormat,
                        endpoint: template.endpoint,
                        model: '',
                        authentication: template.authentication ?? { mode: 'api_key' },
                        apiKey: template.authentication?.mode === 'none' ? '' : value.apiKey,
                      }))
                  }}
                >
                  <option value="">{label('chooseTemplate')}</option>
                  {templates.map(template => (
                    <option
                      key={template.id}
                      value={template.id}
                      disabled={
                        template.authentication?.mode === 'none' && !supportsAuthenticationPolicy
                      }
                    >
                      {template.id === 'local-openai'
                        ? label('localOpenaiTemplate')
                        : template.displayName}
                    </option>
                  ))}
                </IconSelect>
                <span className="text-sm text-muted-foreground">{label('templateHelp')}</span>
              </label>
            )}
            {templateError && (
              <p role="status" className="text-sm text-muted-foreground md:col-span-2">
                {label('templateLoadFailed')}
              </p>
            )}
            {(['endpoint', 'apiKey', 'model', 'id'] as const).map(field => (
              <label key={field} className="text-sm">
                {label(field)}
                {field === 'apiKey' ? (
                  <PasswordInput
                    data-testid={`provider-${field}`}
                    icon={<KeyRound className="h-4 w-4" />}
                    toggleTestId="provider-api-key-toggle"
                    toggleLabel={label('apiKeyToggle')}
                    hideLabel={label('apiKeyToggleHide')}
                    autoComplete="off"
                    required={false}
                    disabled={draft.authentication?.mode === 'none'}
                    value={draft[field] || ''}
                    onChange={event =>
                      setDraft(value => ({ ...value, [field]: event.target.value }))
                    }
                  />
                ) : (
                  <InputWithIcon
                    data-testid={`provider-${field}`}
                    icon={
                      field === 'id' ? (
                        <IdCardLanyard className="h-4 w-4" />
                      ) : field === 'endpoint' ? (
                        <Link className="h-4 w-4" />
                      ) : (
                        <Box className="h-4 w-4" />
                      )
                    }
                    type={field === 'endpoint' ? 'url' : 'text'}
                    autoComplete="off"
                    required={field !== 'id'}
                    disabled={
                      (field === 'id' && draftMode !== 'new-api') ||
                      (draftMode === 'new-model' && field !== 'model')
                    }
                    placeholder={
                      field === 'id'
                        ? label('placeholderId')
                        : field === 'endpoint'
                          ? label('placeholderEndpoint')
                          : label('placeholderModel')
                    }
                    value={draft[field]}
                    onChange={event =>
                      setDraft(value => ({ ...value, [field]: event.target.value }))
                    }
                  />
                )}
              </label>
            ))}
            {draft.authentication?.mode !== 'none' && (
              <p className="text-sm text-text-secondary sm:col-span-2">
                {label('apiKeyStorage')}
              </p>
            )}
            {settings?.supportsModelDiscovery && (
              <ProviderModelDiscovery
                serverId={serverId}
                draft={draft}
                enabled={!busy && identityReady && !saveRecovery}
                ownerScope={JSON.stringify([providerTargetScope(target), scopeVersion])}
                hasStoredKey={
                  draftMode !== 'new-api' &&
                  settings.profiles.some(
                    profile =>
                      profile.id === draft.id &&
                      profile.apiKeyConfigured &&
                      profile.endpoint === draft.endpoint &&
                      profile.apiFormat === draft.apiFormat &&
                      profile.authentication?.mode !== 'none'
                  )
                }
                onSelect={model => setDraft(value => ({ ...value, model }))}
              />
            )}
            <label className="text-sm">
              {label('apiFormat')}
              <IconSelect
                icon={<Code className="h-4 w-4" />}
                data-testid="provider-format"
                aria-label={label('apiFormat')}
                value={draft.apiFormat}
                disabled={draftMode === 'new-model'}
                onChange={event =>
                  setDraft(value => ({
                    ...value,
                    apiFormat: event.target.value,
                    authentication:
                      event.target.value === 'openai_chat_completions'
                        ? value.authentication
                        : { mode: 'api_key' },
                  }))
                }
              >
                {[
                  'openai_chat_completions',
                  'openai_responses',
                  'anthropic_messages',
                  'gemini_generate_content',
                ].map(format => (
                  <option key={format}>{format}</option>
                ))}
              </IconSelect>
            </label>
            {supportsAuthenticationPolicy && (
              <label className="text-sm">
                {label('authentication')}
                <IconSelect
                  icon={<KeySquare className="h-4 w-4" />}
                  data-testid="provider-authentication"
                  aria-label={label('authentication')}
                  value={draft.authentication?.mode ?? 'api_key'}
                  disabled={draftMode === 'new-model'}
                  onChange={event => {
                    const mode = event.target.value === 'none' ? 'none' : 'api_key'
                    setDraft(value => ({
                      ...value,
                      authentication: { mode },
                      apiKey: mode === 'none' ? '' : value.apiKey,
                    }))
                  }}
                >
                  <option value="api_key">{label('authenticationApiKey')}</option>
                  <option value="none" disabled={draft.apiFormat !== 'openai_chat_completions'}>
                    {label('authenticationNone')}
                  </option>
                </IconSelect>
                {draft.authentication?.mode === 'none' && (
                  <p className="text-sm text-muted-foreground">{label('authenticationNoneHelp')}</p>
                )}
              </label>
            )}
            <label className="checkbox-option text-sm">
              <Checkbox
                data-testid="provider-default"
                checked={draft.makeDefault}
                onChange={event =>
                  setDraft(value => ({ ...value, makeDefault: event.target.checked }))
                }
              />
              <Star className="h-4 w-4 text-text-muted" aria-hidden="true" />
              {label(multiple ? 'makeDefaultModel' : 'makeDefault')}
            </label>
          </fieldset>
          <details
            data-testid="provider-advanced-settings"
            className="studio-card-spacing rounded-xl border border-border/50"
          >
            <summary className="cursor-pointer text-sm font-medium">
              {label('advancedSettings')}
            </summary>
            <div className="mt-4 grid gap-4 md:grid-cols-2">
              {(['contextWindowTokens', 'maxOutputTokens'] as const).map(field => (
                <label key={field} className="text-sm">
                  {label(field)}
                  <InputWithIcon
                    data-testid={`provider-${field}`}
                    icon={field === 'contextWindowTokens' ? <ScanText className="size-4" /> : <ListEnd className="size-4" />}
                    type="number"
                    min={field === 'contextWindowTokens' ? 1024 : 1}
                    max={field === 'contextWindowTokens' ? 100_000_000 : undefined}
                    placeholder={String(field === 'contextWindowTokens' ? DEFAULT_PROVIDER_CONTEXT_WINDOW_TOKENS : DEFAULT_PROVIDER_MAX_OUTPUT_TOKENS)}
                    value={draft[field] ?? ''}
                    onChange={event => {
                      const input = event.currentTarget
                      const tokens = input.value === '' && !input.validity.badInput ? null : Number(input.value)
                      setDraft(value => ({ ...value, [field]: tokens }))
                    }}
                  />
                </label>
              ))}
              <p className="text-sm text-muted-foreground md:col-span-2">
                {label('limitsHelp', { context: DEFAULT_PROVIDER_CONTEXT_WINDOW_TOKENS, output: DEFAULT_PROVIDER_MAX_OUTPUT_TOKENS })}
              </p>
              {settings?.supportsModelCapabilities && (
                <fieldset className="space-y-2 md:col-span-2">
                  <legend className="text-sm">{label('capabilities')}</legend>
                  <p className="text-sm text-muted-foreground">{label('capabilitiesHelp')}</p>
                  <div className="flex flex-wrap gap-2">
                    {(['text', 'tools', 'vision', 'reasoning', 'structured_output'] as const).map(
                      capability => (
                        <label key={capability} className="checkbox-option text-sm">
                          <Checkbox
                            data-testid={`provider-capability-${capability}`}
                            checked={(draft.capabilities ?? DEFAULT_PROVIDER_MODEL_CAPABILITIES)[capability]}
                            onChange={event =>
                              setDraft(value => ({
                                ...value,
                                capabilities: {
                                  ...(value.capabilities ?? DEFAULT_PROVIDER_MODEL_CAPABILITIES),
                                  [capability]: event.target.checked,
                                },
                              }))
                            }
                          />
                          {label(`capability_${capability}`)}
                        </label>
                      )
                    )}
                  </div>
                </fieldset>
              )}
            </div>
            {settings?.supportsChatProtocol && draft.apiFormat === 'openai_chat_completions' && (
              <label className="mt-4 block text-sm">
                {label('chatProtocol')}
                <IconSelect
                  data-testid="provider-chat-protocol"
                  icon={<Code />}
                  value={draft.chatProtocol ?? 'auto'}
                  disabled={busy || draftMode === 'new-model'}
                  onChange={event =>
                    setDraft(value => ({
                      ...value,
                      chatProtocol: event.target.value as 'auto' | 'standard' | 'minimax',
                    }))
                  }
                >
                  <option value="auto">{label('chatProtocolAuto')}</option>
                  <option value="standard">{label('chatProtocolStandard')}</option>
                  <option value="minimax">MiniMax</option>
                </IconSelect>
                <span className="mt-2 block text-sm text-muted-foreground">
                  {label('chatProtocolHelp')}
                </span>
              </label>
            )}
            {settings?.supportsModelReasoning && (
              <label className="mt-4 block text-sm">
                {label('reasoningEffort')}
                <IconSelect
                  data-testid="provider-reasoning-effort"
                  icon={<Code />}
                  value={draft.reasoningEffort ?? 'default'}
                  disabled={busy}
                  onChange={event =>
                    setDraft(value => ({ ...value, reasoningEffort: event.target.value }))
                  }
                >
                  {['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'].map(effort => (
                    <option key={effort} value={effort}>
                      {label(`reasoning_${effort}`)}
                    </option>
                  ))}
                  {draft.reasoningEffort &&
                    !['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(
                      draft.reasoningEffort
                    ) && <option value={draft.reasoningEffort}>{draft.reasoningEffort}</option>}
                </IconSelect>
                <span className="mt-2 block text-sm text-muted-foreground">
                  {label('reasoningHelp')}
                </span>
              </label>
            )}
            {settings?.supportsModelReasoningPolicy && (
              <fieldset className="mt-4 space-y-2 text-sm" data-testid="provider-reasoning-policy">
                <legend>{label('reasoningPolicy')}</legend>
                <IconSelect
                  data-testid="provider-reasoning-policy-mode"
                  icon={<Code />}
                  value={draft.reasoningPolicy?.mode ?? 'hidden'}
                  disabled={busy}
                  onChange={event =>
                    setDraft(value => ({
                      ...value,
                      reasoningPolicy: {
                        mode: event.target.value as
                          'hidden' | 'optional' | 'always_on' | 'always_off',
                        efforts: event.target.value === 'optional' ? ['none'] : [],
                      },
                    }))
                  }
                >
                  {['hidden', 'optional', 'always_on', 'always_off'].map(mode => (
                    <option key={mode} value={mode}>
                      {label(`reasoningPolicy_${mode}`)}
                    </option>
                  ))}
                </IconSelect>
                {draft.reasoningPolicy?.mode === 'optional' && (
                  <div className="flex flex-wrap gap-2">
                    {['minimal', 'low', 'medium', 'high', 'xhigh'].map(effort => (
                      <label key={effort} className="checkbox-option text-sm">
                        <Checkbox
                          data-testid={`provider-policy-effort-${effort}`}
                          checked={draft.reasoningPolicy?.efforts.includes(effort) ?? false}
                          disabled={busy}
                          onChange={event => {
                            const checked = event.target.checked
                            setDraft(value => ({
                              ...value,
                              reasoningPolicy: {
                                mode: 'optional',
                                efforts: checked
                                  ? [...(value.reasoningPolicy?.efforts ?? ['none']), effort]
                                  : (value.reasoningPolicy?.efforts ?? []).filter(
                                      item => item !== effort
                                    ),
                              },
                            }))
                          }}
                        />
                        {label(`reasoning_${effort}`)}
                      </label>
                    ))}
                  </div>
                )}
                <p className="text-muted-foreground">{label('reasoningPolicyHelp')}</p>
              </fieldset>
            )}
            {settings?.supportsModelExtraBody && (
              <label className="mt-4 block text-sm">
                {label('extraBody')}
                <textarea
                  data-testid="provider-extra-body"
                  className="mt-2 min-h-32 w-full resize-y rounded-md border border-border bg-background p-3 font-mono text-sm leading-6 outline-none focus:border-primary"
                  value={extraBodyText}
                  onChange={event => setExtraBodyText(event.target.value)}
                  disabled={busy}
                  spellCheck={false}
                  placeholder={'{\n  "thinking": { "type": "adaptive" }\n}'}
                />
                <span className="mt-2 block text-sm text-muted-foreground">
                  {label('extraBodyHelp')}
                </span>
              </label>
            )}
          </details>
          <details className="text-xs text-text-muted">
            <summary className="w-fit cursor-pointer py-1">{label('keySecurityTitle')}</summary>
            <div className="mt-3 space-y-3">
              <InfoBox icon={<Lock />}>{label('keyHelp')}</InfoBox>
              <InfoBox variant="hint">{label(settings?.supportsIndependentProbe ? 'saveTestHelp' : 'validationHelp')}</InfoBox>
            </div>
          </details>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              data-testid="provider-save"
              type="submit"
              pending={saving || feedback?.phase === 'checking'}
              pendingLabel={label(feedback?.phase === 'checking' ? 'connection_checking' : 'saving')}
              disabled={busy || !settings || Boolean(saveRecovery)}
            >
              <StableLabel alternatives={[label('saving'), label('validating'), label('saveAndTest'), label('validateSave')]}>
                {label(settings?.supportsIndependentProbe
                  ? saving ? 'saving' : 'saveAndTest'
                  : saving ? 'validating' : 'validateSave')}
              </StableLabel>
            </Button>
            {editorOpen && editorStatus}
          </div>
        </fieldset>
      </form>
      {notice && (
        <div role="status" className="text-sm text-muted-foreground">
          {notice}
        </div>
      )}
      {probeResult && (
        <div data-testid="provider-probe-result" className="space-y-1 text-sm">
          <p role="status">
            {probeResult.provider} · {probeResult.model}:{' '}
            {isOllamaContextCheck
              ? label('ollamaContextCheck')
              : label(
                  probeResult.success
                    ? 'probeSuccess'
                    : `probe_${probeResult.errorType ?? 'response'}`
                )}
          </p>
          {isOllamaContextCheck ? (
            !probeResult.ollamaContextWindow ||
            typeof probeResult.ollamaContextWindow.observedTokens !== 'number' ? (
              <p role="note" data-testid="provider-ollama-context-unverified">
                {label('ollamaContextUnverified')}
              </p>
            ) : (
              <>
                <p role="note" data-testid="provider-ollama-context-snapshot">
                  {label('ollamaContextSnapshot', {
                    configuredTokens: probeResult.ollamaContextWindow.configuredTokens,
                    observedTokens: probeResult.ollamaContextWindow.observedTokens,
                  })}
                </p>
                {probeResult.ollamaContextWindow.observedTokens <
                  probeResult.ollamaContextWindow.configuredTokens && (
                  <p
                    role="alert"
                    data-testid="provider-ollama-context-warning"
                    className="text-warning"
                  >
                    {label('ollamaContextBelowConfigured', {
                      configuredTokens: probeResult.ollamaContextWindow.configuredTokens,
                      observedTokens: probeResult.ollamaContextWindow.observedTokens,
                    })}
                  </p>
                )}
              </>
            )
          ) : probeResult.success ? (
            <p role="note" data-testid="provider-probe-window-unchecked">
              {label('connectionOnlyWindowUnchecked')}
            </p>
          ) : null}
        </div>
      )}
    </SettingsPage>
  )
}
