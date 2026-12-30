import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Button, ButtonPendingContent } from '@/components/ui/button'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { useTranslation } from '@/hooks/useTranslation'
import type { KnowledgeConsoleApi } from '@/kcoder/knowledgeHubConsole'
import { KnowledgeHubFailureLine } from './KnowledgeHubNotices'
import { LoadingLine } from './KnowledgeHubParts'
import { FIELD_CLASS } from './KnowledgeHubKbSettingsFields'
import { classifyKnowledgeHubFailure, type KnowledgeHubFailure } from './knowledgeHubErrors'

interface Account {
  user: {
    username: string
    displayName?: string | null
    email?: string | null
    defaultWorkspaceId?: string | null
    mustChangePassword: boolean
  }
  workspaces: Array<{ id: string; name: string }>
}

type Outcome = 'profileSaved' | 'passwordChanged' | 'passwordMismatch' | 'passwordPolicy' | 'passwordFailed'

function AccountContent({ api, onRefresh }: { api: KnowledgeConsoleApi; onRefresh: () => void }) {
  const { t } = useTranslation('knowledgeHub')
  const defaultWorkspaceId = useId()
  const [account, setAccount] = useState<Account | null>(null)
  const [displayName, setDisplayName] = useState('')
  const [defaultWorkspace, setDefaultWorkspace] = useState('')
  const [readAttempt, setReadAttempt] = useState(0)
  const [readFailure, setReadFailure] = useState<KnowledgeHubFailure | null>(null)
  const [saveFailure, setSaveFailure] = useState<KnowledgeHubFailure | null>(null)
  const [pending, setPending] = useState<'profile' | 'password' | null>(null)
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const alive = useRef(false)
  const inFlight = useRef(false)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  useEffect(() => {
    let current = true
    void api.read<Account>('account').then(value => {
      if (!current) return
      setAccount(value)
      setDisplayName(value.user.displayName ?? '')
      setDefaultWorkspace(value.user.defaultWorkspaceId ?? '')
      setReadFailure(null)
    }).catch(cause => {
      if (current) setReadFailure(classifyKnowledgeHubFailure(cause))
    })
    return () => { current = false }
  }, [api, readAttempt])

  const submitProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!account || account.user.mustChangePassword || inFlight.current) return
    const body = {
      ...(displayName.trim() !== (account.user.displayName ?? '') ? { displayName: displayName.trim() } : {}),
      ...(defaultWorkspace !== (account.user.defaultWorkspaceId ?? '') ? { defaultWorkspaceId: defaultWorkspace || null } : {}),
    }
    if (!Object.keys(body).length) return
    inFlight.current = true
    setPending('profile')
    setSaveFailure(null)
    setOutcome(null)
    try {
      const updated = await api.write<Account['user']>('updateAccount', { body })
      if (alive.current) {
        const user = updated ?? { ...account.user, ...body }
        setAccount({ ...account, user })
        setDisplayName(user.displayName ?? '')
        setDefaultWorkspace(user.defaultWorkspaceId ?? '')
        setOutcome('profileSaved')
        onRefresh()
      }
    } catch (cause) {
      if (alive.current) setSaveFailure(classifyKnowledgeHubFailure(cause))
    } finally {
      inFlight.current = false
      if (alive.current) setPending(null)
    }
  }

  const submitPassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!account || inFlight.current) return
    const fields = new FormData(event.currentTarget)
    const currentPassword = String(fields.get('currentPassword') ?? '')
    const newPassword = String(fields.get('newPassword') ?? '')
    if (!currentPassword) return
    if (newPassword !== fields.get('confirmPassword')) {
      setOutcome('passwordMismatch')
      return
    }
    const length = [...newPassword].length
    if (length < 10 || length > 128 || newPassword.toLowerCase() === account.user.username.toLowerCase()) {
      setOutcome('passwordPolicy')
      return
    }
    event.currentTarget.reset()
    inFlight.current = true
    setPending('password')
    setSaveFailure(null)
    setOutcome(null)
    try {
      await api.write('changePassword', { body: { currentPassword, newPassword } })
      if (alive.current) {
        setAccount({ ...account, user: { ...account.user, mustChangePassword: false } })
        setOutcome('passwordChanged')
        onRefresh()
      }
    } catch {
      if (alive.current) setOutcome('passwordFailed')
    } finally {
      inFlight.current = false
      if (alive.current) setPending(null)
    }
  }

  if (readFailure) return <KnowledgeHubFailureLine failure={readFailure} onRetry={() => {
    setReadFailure(null)
    setReadAttempt(value => value + 1)
  }} />
  if (!account) return <LoadingLine label={t('accountAdmin.loading')} />
  const forced = account.user.mustChangePassword
  const profileChanged = displayName.trim() !== (account.user.displayName ?? '') ||
    defaultWorkspace !== (account.user.defaultWorkspaceId ?? '')
  const successful = outcome === 'profileSaved' || outcome === 'passwordChanged'
  return (
    <div className="space-y-5" data-testid="knowledge-hub-account">
      {forced && <p role="status" className="rounded-lg bg-warning/10 px-3 py-2 text-sm">{t('accountAdmin.passwordRequired')}</p>}
      {!forced && (
        <form className="max-w-xl space-y-3" onSubmit={submitProfile}>
          <h3 className="text-sm font-medium">{t('accountAdmin.profile')}</h3>
          <p className="text-sm text-text-secondary">{account.user.username}{account.user.email ? ` · ${account.user.email}` : ''}</p>
          <label className="block text-sm text-text-secondary">
            {t('accountAdmin.displayName')}
            <input className={FIELD_CLASS} value={displayName} onChange={event => setDisplayName(event.target.value)} disabled={pending !== null} />
          </label>
          <div className="space-y-1">
            <label className="block text-sm text-text-secondary" htmlFor={defaultWorkspaceId}>{t('accountAdmin.defaultWorkspace')}</label>
            <SettingsSelect id={defaultWorkspaceId} value={defaultWorkspace} disabled={pending !== null}
              onChange={event => setDefaultWorkspace(event.target.value)}>
              <option value="">{t('accountAdmin.noDefaultWorkspace')}</option>
              {account.workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
            </SettingsSelect>
          </div>
          <Button type="submit" size="sm" variant="primary" className="relative" disabled={!profileChanged || pending !== null}>
            <ButtonPendingContent pending={pending === 'profile'}>{t('accountAdmin.saveProfile')}</ButtonPendingContent>
          </Button>
        </form>
      )}
      <form className="max-w-xl space-y-3" onSubmit={submitPassword} key={forced ? 'forced' : 'voluntary'}>
        <h3 className="text-sm font-medium">{t('accountAdmin.changePassword')}</h3>
        <label className="block text-sm text-text-secondary">
          {t('accountAdmin.currentPassword')}
          <input type="password" className={FIELD_CLASS} name="currentPassword" required
            autoComplete="current-password" disabled={pending !== null} />
        </label>
        <label className="block text-sm text-text-secondary">
          {t('accountAdmin.newPassword')}
          <input type="password" className={FIELD_CLASS} name="newPassword" required
            autoComplete="new-password" disabled={pending !== null} />
        </label>
        <label className="block text-sm text-text-secondary">
          {t('accountAdmin.confirmPassword')}
          <input type="password" className={FIELD_CLASS} name="confirmPassword" required
            autoComplete="new-password" disabled={pending !== null} />
        </label>
        <p className="text-xs text-text-muted">{t('accountAdmin.passwordPolicy')}</p>
        <Button type="submit" size="sm" variant="primary" disabled={pending !== null} className="relative">
          <ButtonPendingContent pending={pending === 'password'}>{t('accountAdmin.changePassword')}</ButtonPendingContent>
        </Button>
      </form>
      {saveFailure && <KnowledgeHubFailureLine failure={saveFailure} />}
      {outcome && <p role={successful ? 'status' : 'alert'} className={successful ? 'text-sm text-text-secondary' : 'text-sm text-destructive'}>
        {t(`accountAdmin.${outcome}`)}
      </p>}
    </div>
  )
}

export function KnowledgeHubAccountAdmin({ api, onRefresh }: { api: KnowledgeConsoleApi; onRefresh: () => void }) {
  const { connectionId, revision, activeWorkspaceId } = api.connection
  return <AccountContent key={JSON.stringify([connectionId, revision, activeWorkspaceId])} api={api} onRefresh={onRefresh} />
}
