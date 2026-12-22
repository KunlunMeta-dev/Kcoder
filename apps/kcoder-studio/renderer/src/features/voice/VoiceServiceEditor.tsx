import { useEffect, useId, useRef, useState } from 'react'
import { AudioLines, Cpu, Globe, KeyRound, Link2, MapPin, Search, Tag, Volume2 } from 'lucide-react'
import {
  SettingsDialog,
  IconSelect,
  InputWithIcon,
  PasswordInput,
} from '@/components/settings/settings-ui'
import { useTranslation } from '@/hooks/useTranslation'
import {
  cloudSpeechPreset,
  cloudSpeechProtocols,
  miniMaxBases,
} from '../../../../shared/cloudSpeech.mjs'
import { manageVoice, type VoiceConfig, type VoiceKind } from './voiceService'
import {
  isTokenPlanBase,
  tokenPlanBase,
  tokenPlanModel,
  tokenPlanVoices,
} from '../../../../shared/voiceTokenPlan.mjs'

const voiceAction =
  'rounded-lg bg-surface px-3 py-2 text-sm text-text-primary hover:bg-muted disabled:opacity-50'
const fieldIcons = {
  label: <Tag />,
  base: <Link2 />,
  model: <Cpu />,
  voice: <Volume2 />,
  region: <MapPin />,
}

export function VoiceServiceEditor({
  kind,
  initial,
  close,
  saved,
}: {
  kind: VoiceKind
  initial?: VoiceConfig
  close: () => void
  saved: (kind: VoiceKind, id: string) => void
}) {
  const { t } = useTranslation('chat')
  const [data, setData] = useState<VoiceConfig>(
    initial ?? {
      kind,
      label: '',
      protocol: 'openai',
      base: '',
      model: '',
      voice: '',
      region: '',
      pem: '',
    }
  )
  const credentialFieldId = useId()
  const secretFieldId = useId()
  const [key, setKey] = useState('')
  const [credentialId, setCredentialId] = useState('')
  const [clear, setClear] = useState(false)
  const [pending, setPending] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [notice, setNotice] = useState('')
  const [models, setModels] = useState<string[]>(kind === 'asr' ? (initial?.choices ?? []) : [])
  const [voices, setVoices] = useState<string[]>(kind === 'tts' ? (initial?.choices ?? []) : [])
  const [voiceNames, setVoiceNames] = useState<Record<string, string>>({})
  const [query, setQuery] = useState('')
  const [customVoice, setCustomVoice] = useState(
    Boolean(
      initial?.protocol === 'token-plan' &&
      initial.voice &&
      !tokenPlanVoices.includes(initial.voice)
    )
  )
  const request = useRef<AbortController | null>(null)
  const discovered = useRef(false)
  const [fetching, setFetching] = useState(false)
  useEffect(() => () => request.current?.abort(), [])
  const resetChoices = () => {
    request.current?.abort()
    request.current = null
    discovered.current = false
    setFetching(false)
    setModels([])
    setVoiceNames({})
    setQuery('')
    setVoices([])
    setNotice('')
  }
  const azure = data.protocol === 'azure'
  const tokenPlan = data.protocol === 'token-plan'
  const tts = kind === 'tts'
  const cloud = cloudSpeechPreset(data.protocol, kind, data.model)
  const presetVoice = tokenPlan || !!cloud
  const voiceList = tokenPlan
    ? tokenPlanVoices
    : cloud
      ? [
          ...new Set([
            ...cloud.voices,
            ...voices,
            ...(!customVoice && data.voice ? [data.voice] : []),
          ]),
        ]
      : voices
  const voiceLabel = (id: string) =>
    Object.hasOwn(voiceNames, id) ? voiceNames[id] + ' · ' + id : id
  const filter = query.trim().toLowerCase()
  const filtered = filter
    ? voiceList.filter(id => voiceLabel(id).toLowerCase().includes(filter))
    : voiceList
  const visible =
    filter && !customVoice && !filtered.includes(data.voice) ? [data.voice, ...filtered] : filtered
  const presetName = t('voice.editor.tokenPlan')
  const idLabel =
    data.protocol === 'tencent'
      ? 'SecretId'
      : data.protocol === 'volcengine' && data.legacy
        ? 'App ID'
        : ''
  const keyLabel =
    data.protocol === 'tencent'
      ? 'SecretKey'
      : data.protocol === 'volcengine' && data.legacy
        ? 'Access Token'
        : 'API Key'
  const displayName = (protocol: VoiceConfig['protocol']) =>
    protocol === 'token-plan'
      ? presetName
      : cloudSpeechPreset(protocol, kind)
        ? t('voice.editor.' + protocol)
        : ''
  const allowKeyReuse =
    initial?.protocol === data.protocol &&
    Boolean(initial.legacy) === Boolean(data.legacy) &&
    initial.base === data.base
  const keepKey =
    initial?.hasKey &&
    allowKeyReuse &&
    !credentialId &&
    initial.region === data.region &&
    initial.base === data.base &&
    initial.pem === data.pem
  const change = (patch: Partial<VoiceConfig>) => {
    const preset = patch.protocol && cloudSpeechPreset(patch.protocol, kind)
    const customLabel = data.label === displayName(data.protocol) ? '' : data.label
    if (preset && patch.protocol) {
      patch = {
        protocol: patch.protocol,
        base: preset.base,
        legacy: false,
        region: '',
        pem: '',
        label: customLabel || displayName(patch.protocol),
        model: preset.models[0],
        voice: preset.voices[0] ?? '',
      }
    } else if (patch.protocol === 'token-plan' || (patch.base && isTokenPlanBase(patch.base))) {
      patch = {
        protocol: 'token-plan',
        base: tokenPlanBase,
        pem: '',
        region: '',
        label: customLabel || presetName,
        legacy: false,
        model: tokenPlanModel[kind],
        voice: tts ? tokenPlanVoices[0] : '',
      }
    }
    if (data.protocol === 'volcengine' && patch.model && !patch.protocol) {
      patch.voice = cloudSpeechPreset(data.protocol, kind, patch.model)?.voices[0] ?? ''
      setVoices([])
      setCustomVoice(false)
    }
    setData(old => ({ ...old, ...patch }))
    setNotice('')
    if (
      'base' in patch ||
      'region' in patch ||
      'protocol' in patch ||
      'pem' in patch ||
      'legacy' in patch
    ) {
      resetChoices()
      setKey('')
      setCredentialId('')
      setCustomVoice(false)
      setClear(false)
    }
  }
  const run = async (action: 'save' | 'delete' | 'discover') => {
    if (pending) return
    if (request.current && action === 'discover') return
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setPending(action !== 'discover')
    setFetching(action === 'discover')
    if (action === 'discover') discovered.current = true
    setNotice('')
    try {
      const result = await manageVoice(
        action,
        { ...data, choices: (tts ? voiceList : models).slice(0, 31) },
        key,
        clear,
        AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]),
        credentialId || undefined
      )
      if (controller.signal.aborted) return
      if (action !== 'discover') {
        saved(kind, action === 'delete' ? '' : result.id)
        return
      }
      setQuery('')
      setVoiceNames(result.voiceNames ?? {})
      setModels(result.models ?? [])
      setVoices(result.voices ?? [])
      setNotice(
        data.protocol === 'minimax' && tts && result.voices?.length
          ? 'voiceCount'
          : !result.models?.length && !result.voices?.length
            ? 'manual'
            : tts && !result.voices?.length
              ? 'manualVoice'
              : 'fetched'
      )
    } catch (error) {
      if (!controller.signal.aborted) {
        const code = error instanceof Error ? error.message : ''
        setNotice(
          code === 'VOICE_UPSTREAM_AUTH'
            ? 'unauthorized'
            : code === 'VOICE_INVALID_CONFIG'
              ? cloud
                ? 'cloudInvalid'
                : 'invalid'
              : code === 'VOICE_CHANGED'
                ? 'changed'
                : code === 'VOICE_STORAGE_ERROR'
                  ? 'storage'
                  : 'failed'
        )
      }
    } finally {
      if (request.current === controller) {
        request.current = null
        if (!controller.signal.aborted) {
          setPending(false)
          setFetching(false)
        }
      }
    }
  }
  const discoverOnFocus = () => {
    if (discovered.current || presetVoice) return
    if (azure ? data.region && (key || keepKey) : /^https?:\/\//i.test(data.base)) {
      void run('discover')
    }
  }
  const field = (
    name: 'label' | 'region' | 'base' | 'model' | 'voice',
    placeholder: string,
    list: string[] = []
  ) => (
    <div className="space-y-1">
      <label className="block text-sm">
        {t('voice.editor.' + (name === 'voice' && presetVoice ? 'customVoice' : name))}
        <InputWithIcon
          icon={fieldIcons[name]}
          value={data[name]}
          readOnly={presetVoice && (name === 'base' || name === 'model')}
          aria-label={t('voice.editor.' + (name === 'voice' && presetVoice ? 'customVoice' : name))}
          placeholder={placeholder}
          onFocus={name === 'model' || name === 'voice' ? discoverOnFocus : undefined}
          autoComplete="off"
          onChange={event => change({ [name]: event.target.value })}
          required
        />
      </label>
      {list.length > 0 && (
        <IconSelect
          icon={<AudioLines />}
          value={list.includes(data[name]) ? data[name] : ''}
          aria-label={t('voice.editor.pick') + t('voice.editor.' + name)}
          onChange={event => change({ [name]: event.target.value })}
        >
          <option value="" disabled>
            {t('voice.editor.pick')}
          </option>
          {list.map(id => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </IconSelect>
      )}
    </div>
  )
  return (
    <SettingsDialog
      title={t('voice.editor.' + (initial ? 'edit' : 'add')) + ' · ' + t('voice.' + kind)}
      testId="voice-service-editor"
      className="max-w-3xl"
      pending={pending}
      onClose={close}
      closeLabel={t('voice.dismiss')}
    >
      <form
        onSubmit={event => {
          event.preventDefault()
          if (!deleting) void run('save')
        }}
      >
        <fieldset disabled={pending} className="space-y-3 text-sm text-text-primary">
          <p className="text-text-secondary">{t('voice.editor.scope')}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-sm">
              {t('voice.editor.protocol')}
              <IconSelect
                icon={<Globe />}
                aria-label={t('voice.editor.protocol')}
                value={data.protocol}
                onChange={event =>
                  change({
                    protocol: event.target.value as VoiceConfig['protocol'],
                    label: data.label === displayName(data.protocol) ? '' : data.label,
                    legacy: false,
                    base: '',
                    region: '',
                    model: '',
                    voice: '',
                    pem: '',
                  })
                }
              >
                <option value="openai">OpenAI Audio API</option>
                <option value="token-plan">{presetName}</option>
                {cloudSpeechProtocols.map(protocol => (
                  <option key={protocol} value={protocol}>
                    {displayName(protocol)}
                  </option>
                ))}
                <option value="azure">Azure Speech</option>
              </IconSelect>
            </label>
            {field('label', t('voice.editor.nameHint'))}
          </div>
          {cloud ? (
            <>
              <p className="text-sm text-text-secondary">
                {t('voice.editor.' + data.protocol + 'Hint')}
              </p>
              {data.protocol === 'minimax' && (
                <label className="block text-sm">
                  {t('voice.editor.site')}
                  <IconSelect
                    icon={<Globe />}
                    aria-label={t('voice.editor.site')}
                    value={data.base}
                    onChange={e => change({ base: e.target.value, voice: cloud.voices[0] ?? '' })}
                  >
                    {miniMaxBases.map((base, i) => (
                      <option key={base} value={base}>
                        {t(i ? 'voice.editor.globalSite' : 'voice.editor.chinaSite')} ·{' '}
                        {new URL(base).hostname}
                      </option>
                    ))}
                  </IconSelect>
                </label>
              )}
              {data.protocol === 'volcengine' && (
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={!!data.legacy}
                    onChange={e => change({ legacy: e.target.checked })}
                  />
                  {t('voice.editor.legacyVolc')}
                </label>
              )}
              {idLabel && (
                <div className="space-y-1">
                  <label className="block text-sm" htmlFor={credentialFieldId}>
                    {idLabel}
                  </label>
                  <PasswordInput
                    id={credentialFieldId}
                    icon={<KeyRound />}
                    aria-label={idLabel}
                    autoComplete="off"
                    toggleLabel={t('voice.editor.toggle')}
                    required={!(allowKeyReuse && initial?.hasCredentialId)}
                    placeholder={
                      allowKeyReuse && initial?.hasCredentialId
                        ? idLabel + ' · ' + t('voice.editor.keepKey')
                        : idLabel
                    }
                    value={credentialId}
                    onChange={e => {
                      setCredentialId(e.target.value)
                      setNotice('')
                    }}
                  />
                </div>
              )}
            </>
          ) : azure ? (
            field('region', 'eastus')
          ) : tokenPlan ? (
            <>
              {field('base', tokenPlanBase)}
              <p className="text-xs text-text-secondary">{t('voice.editor.tokenPlanHint')}</p>
            </>
          ) : (
            <>
              {field('base', 'https://example.com/v1')}
              <p className="text-xs text-text-secondary">
                {t('voice.editor.baseHint')} {tts ? '/audio/speech' : '/audio/transcriptions'}
              </p>
              {data.base.startsWith('http://') && (
                <p className="text-xs text-text-secondary">{t('voice.editor.http')}</p>
              )}
              <details open={!!data.pem}>
                <summary className="cursor-pointer">{t('voice.editor.certificate')}</summary>
                <textarea
                  className="mt-2 w-full rounded-lg border border-border bg-surface p-2 font-mono text-xs"
                  aria-label={t('voice.editor.certificate')}
                  rows={4}
                  value={data.pem}
                  placeholder="-----BEGIN CERTIFICATE-----"
                  onChange={event => change({ pem: event.target.value })}
                />
              </details>
            </>
          )}
          <div className="space-y-1">
            <label className="block text-sm" htmlFor={secretFieldId}>
              {keyLabel}
            </label>
            <PasswordInput
              id={secretFieldId}
              icon={<KeyRound />}
              aria-label={keyLabel}
              autoComplete="new-password"
              required={Boolean((azure || presetVoice) && !keepKey)}
              toggleLabel={t('voice.editor.toggle')}
              value={key}
              placeholder={
                keepKey && !clear ? keyLabel + ' · ' + t('voice.editor.keepKey') : keyLabel
              }
              onChange={event => {
                resetChoices()
                setKey(event.target.value)
                setClear(false)
              }}
            />
          </div>
          {initial?.hasKey && !azure && !presetVoice && (
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={clear}
                onChange={e => {
                  resetChoices()
                  setClear(e.target.checked)
                  setKey('')
                }}
              />
              {t('voice.editor.clearKey')}
            </label>
          )}
          {((!presetVoice && (!azure || tts)) || (tts && data.protocol === 'minimax')) && (
            <button
              className={voiceAction}
              type="button"
              disabled={fetching || (!!cloud && !key && !keepKey)}
              onClick={() => void run('discover')}
            >
              {t(
                fetching
                  ? 'voice.checking'
                  : cloud
                    ? 'voice.editor.loadVoices'
                    : 'voice.editor.discover'
              )}
            </button>
          )}
          {cloud && (
            <label className="block text-sm">
              {t(data.protocol === 'volcengine' ? 'voice.editor.resourceId' : 'voice.editor.model')}
              <IconSelect
                icon={<Cpu />}
                aria-label={t(
                  data.protocol === 'volcengine' ? 'voice.editor.resourceId' : 'voice.editor.model'
                )}
                value={data.model}
                onChange={event => change({ model: event.target.value })}
              >
                {cloud.models.map(id => (
                  <option value={id} key={id}>
                    {id}
                  </option>
                ))}
              </IconSelect>
            </label>
          )}
          {!azure &&
            !cloud &&
            field(
              'model',
              tokenPlan ? tokenPlanModel[kind] : tts ? 'tts-1' : 'whisper-1',
              tokenPlan ? [] : models
            )}
          {tts && data.protocol === 'minimax' && voiceList.length > 8 && (
            <div className="space-y-1">
              <InputWithIcon
                icon={<Search />}
                aria-label={t('voice.editor.filter')}
                placeholder={t('voice.editor.filter')}
                value={query}
                onKeyDown={e => {
                  if (e.key === 'Enter') e.preventDefault()
                }}
                onChange={e => setQuery(e.target.value)}
              />
              {filter && (
                <p className="text-xs text-text-secondary">
                  {t('voice.editor.matches', { count: filtered.length })}
                </p>
              )}
            </div>
          )}
          {tts && presetVoice && (
            <label className="block text-sm">
              {t('voice.editor.voice')}
              <IconSelect
                icon={<AudioLines />}
                aria-label={t('voice.editor.voice')}
                value={customVoice ? '' : data.voice}
                onChange={event => {
                  setQuery('')
                  setCustomVoice(!event.target.value)
                  change({ voice: event.target.value })
                }}
              >
                {visible.map(id => (
                  <option key={id} value={id}>
                    {voiceLabel(id)}
                  </option>
                ))}
                <option value="">{t('voice.editor.customVoice')}</option>
              </IconSelect>
            </label>
          )}
          {tts &&
            (!presetVoice || customVoice) &&
            field(
              'voice',
              azure ? 'zh-CN-XiaoxiaoNeural' : presetVoice ? voiceList[0] : 'alloy',
              presetVoice ? [] : voices
            )}
          {notice && (
            <p
              role="status"
              className={
                [
                  'invalid',
                  'cloudInvalid',
                  'unauthorized',
                  'storage',
                  'changed',
                  'failed',
                ].includes(notice)
                  ? 'text-destructive'
                  : 'text-text-secondary'
              }
            >
              {t('voice.editor.' + notice, { count: voices.length })}
            </p>
          )}
          {deleting && <p>{t('voice.editor.confirmDelete')}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            {initial && (
              <button
                type="button"
                className={voiceAction + ' mr-auto'}
                onClick={() => (deleting ? void run('delete') : setDeleting(true))}
              >
                {t(deleting ? 'voice.editor.deleteNow' : 'voice.editor.delete')}
              </button>
            )}
            <button
              type="button"
              className={voiceAction}
              onClick={() => (deleting ? setDeleting(false) : close())}
            >
              {t('voice.editor.cancel')}
            </button>
            {!deleting && (
              <button
                type="submit"
                className="rounded-lg bg-text-primary px-3 py-2 text-background"
              >
                {t(pending ? 'voice.checking' : 'voice.editor.save')}
              </button>
            )}
          </div>
        </fieldset>
      </form>
    </SettingsDialog>
  )
}
