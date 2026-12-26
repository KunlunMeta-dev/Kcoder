import { useRef, useState } from 'react'
import { AlertTriangle, KeyRound, Server, UserRound } from 'lucide-react'
import { Button, ButtonPendingContent } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { InputWithIcon, PasswordInput } from '@/components/settings/settings-ui'
import { useTranslation } from '@/hooks/useTranslation'
import { knowledgeHubApi, type KnowledgeHubConnection } from '@/kcoder/knowledgeHubApi'
import { classifyKnowledgeHubFailure, type KnowledgeHubFailure } from './knowledgeHubErrors'
import { KnowledgeHubFailureLine } from './KnowledgeHubNotices'
import { isUnencryptedAddress, normalizeServerAddress } from './knowledgeHubFormat'

// Validate before echoing a target or sending credentials. Only the target resolves the host.
function checkedAddress(value: string) {
  const address = normalizeServerAddress(value)
  if (!/^https?:\/\/[^/\\]/i.test(address) || /[\\?#\s]/.test(address)) return ''
  try {
    const url = new URL(address)
    if (url.username || url.password || !url.hostname || /^https?:\/\/[^/]*@/i.test(address)) return ''
    if (!url.hostname.startsWith('[')) {
      const labels = url.hostname.replace(/\.$/, '').split('.')
      if (labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return ''
    }
    return url.href.replace(/\/+$/, '')
  } catch {
    return ''
  }
}

export type KnowledgeHubLoginMode =
  | { kind: 'add' }
  | { kind: 'relogin'; connection: KnowledgeHubConnection }

export function KnowledgeHubLoginDialog({
  serverId,
  targetName,
  mode,
  onClose,
  onSignedIn,
  onUnknownOutcome,
  isCurrent,
}: {
  serverId: string
  targetName: string
  mode: KnowledgeHubLoginMode
  onClose: () => void
  onSignedIn: (connection: KnowledgeHubConnection) => void
  /** A lost sign-in receipt: the connection list is the authority, never a blind resend. */
  onUnknownOutcome: () => void
  isCurrent: () => boolean
}) {
  const { t } = useTranslation('knowledgeHub')
  const relogin = mode.kind === 'relogin' ? mode.connection : null
  const [address, setAddress] = useState(relogin?.baseUrl ?? '')
  const [username, setUsername] = useState(relogin?.principal.login ?? '')
  const [password, setPassword] = useState('')
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null)
  const inFlight = useRef(false)
  const unencrypted = relogin ? relogin.insecureTransport : isUnencryptedAddress(address)
  const baseUrl = relogin ? relogin.baseUrl : checkedAddress(address)
  const invalidAddress = Boolean(address.trim() && !baseUrl)
  const ready = Boolean(baseUrl && username.trim() && password)

  const submit = async () => {
    if (!ready || inFlight.current || !isCurrent()) return
    inFlight.current = true
    const secret = password
    // The password leaves the form immediately; only the target ever stores tokens.
    setPassword('')
    setPending(true)
    setFailure(null)
    try {
      const result = await knowledgeHubApi.login(serverId, {
        baseUrl,
        username: relogin ? relogin.principal.login : username.trim(),
        password: secret,
        ...(relogin ? { connectionId: relogin.connectionId } : {}),
      })
      if (!isCurrent()) return
      onSignedIn(result.connection)
    } catch (cause) {
      if (!isCurrent()) return
      const classified = classifyKnowledgeHubFailure(cause)
      setFailure(classified)
      if (classified.kind === 'timeout') onUnknownOutcome()
      requestAnimationFrame(() => document.getElementById('knowledge-hub-password')?.focus())
    } finally {
      inFlight.current = false
      if (isCurrent()) setPending(false)
    }
  }

  return (
    <ModalDialog
      title={relogin ? t('login.reloginTitle') : t('login.title')}
      testId="knowledge-hub-login-dialog"
      pending={pending}
      onClose={onClose}
      closeLabel={t('actions.close')}
    >
      <form
        className="mt-4 space-y-4"
        noValidate
        onSubmit={event => {
          event.preventDefault()
          void submit()
        }}
      >
        {relogin && (
          <p className="text-sm text-text-secondary" data-testid="knowledge-hub-relogin-hint">
            {t('login.reloginHint')}
          </p>
        )}
        <div>
          <label htmlFor="knowledge-hub-address" className="block text-sm text-text-secondary">
            {t('login.address')}
          </label>
          <InputWithIcon
            icon={<Server className="size-4" />}
            id="knowledge-hub-address"
            data-testid="knowledge-hub-address"
            type="url"
            aria-invalid={invalidAddress}
            aria-describedby={address.trim() && !relogin ? 'knowledge-hub-address-hint' : undefined}
            inputMode="url"
            autoComplete="url"
            spellCheck={false}
            maxLength={2048}
            placeholder={t('login.addressPlaceholder')}
            value={address}
            readOnly={Boolean(relogin)}
            disabled={pending}
            autoFocus={!relogin}
            onChange={event => {
              setAddress(event.target.value)
              setFailure(null)
            }}
          />
          {address.trim() && !relogin && (
            <p id="knowledge-hub-address-hint" role="status"
              className={`mt-1 break-all text-sm ${invalidAddress ? 'text-destructive' : 'text-text-secondary'}`}>
              {invalidAddress ? t('login.invalidAddress') : t('login.targetAddress', { address: baseUrl })}
            </p>
          )}
          {unencrypted && baseUrl && (
            <p
              className="mt-1 flex items-start gap-1.5 text-sm text-text-secondary"
              data-testid="knowledge-hub-insecure-warning"
            >
              <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
              {t('login.insecureWarning')}
            </p>
          )}
        </div>
        <div>
          <label htmlFor="knowledge-hub-username" className="block text-sm text-text-secondary">
            {t('login.username')}
          </label>
          <InputWithIcon
            icon={<UserRound className="size-4" />}
            id="knowledge-hub-username"
            data-testid="knowledge-hub-username"
            autoComplete="username"
            spellCheck={false}
            maxLength={256}
            placeholder={t('login.usernamePlaceholder')}
            value={username}
            readOnly={Boolean(relogin)}
            disabled={pending}
            onChange={event => {
              setUsername(event.target.value)
              setFailure(null)
            }}
          />
        </div>
        <div>
          <label htmlFor="knowledge-hub-password" className="block text-sm text-text-secondary">
            {t('login.password')}
          </label>
          <PasswordInput
            icon={<KeyRound className="size-4" />}
            id="knowledge-hub-password"
            data-testid="knowledge-hub-password"
            toggleTestId="knowledge-hub-password-toggle"
            toggleLabel={t('login.showPassword')}
            hideLabel={t('login.hidePassword')}
            autoComplete="current-password"
            maxLength={1024}
            value={password}
            disabled={pending}
            autoFocus={Boolean(relogin)}
            onChange={event => setPassword(event.target.value)}
          />
        </div>
        {failure && (
          <KnowledgeHubFailureLine
            failure={failure}
            target={targetName}
            testId="knowledge-hub-login-error"
          />
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onClose}>
            {t('actions.cancel')}
          </Button>
          <Button
            type="submit"
            size="sm"
            variant="primary"
            className="relative"
            data-testid="knowledge-hub-login-submit"
            disabled={pending || !ready}
          >
            <ButtonPendingContent pending={pending} pendingLabel={t('login.signingIn')}>
              {t('login.submit')}
            </ButtonPendingContent>
          </Button>
        </div>
      </form>
    </ModalDialog>
  )
}
