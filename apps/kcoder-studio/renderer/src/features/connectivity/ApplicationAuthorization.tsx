import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { Button } from '@/components/ui/button'
import { createRandomUuid } from '@/lib/random-id'
import { ConnectivityClient, ConnectivityClientError } from './client'
import type { ConnectionView } from './types'
import type { ApplicationAuthorizationOwner } from './nativeApplicationAuthorization'

interface Authorization { authorizationId: string; authorizationUrl: string; state: 'waiting'; expiresAt: string }
interface AuthorizationConnection { client: ConnectivityClient; connectionId: string; revision: string }
interface AuthorizationLifetime {
  owner: AuthorizationConnection
  operationId: string
  native: ApplicationAuthorizationOwner | null
  started: boolean
  cancelRequested: boolean
}
export function ApplicationAuthorization({ client, connection, onChanged, onClose, createNativeAuthorization }: { client: ConnectivityClient; connection: ConnectionView; onChanged: () => void; onClose: () => void; createNativeAuthorization?: (connection: ConnectionView) => ApplicationAuthorizationOwner }) {
  const { i18n } = useTranslation(), zh = i18n.language.startsWith('zh')
  const [cancelled, setCancelled] = useState(false)
  const [authorization, setAuthorization] = useState<Authorization | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [nativeFactory] = useState(() => createNativeAuthorization)
  const [scope] = useState(() => client.scopeIdentity())
  const { id: connectionId, revision } = connection
  const owner = useMemo(() => ({ client, connectionId, revision }), [client, connectionId, revision])
  const activeAuthorization = useRef<AuthorizationLifetime | null>(null)
  const [previousOwner, setPreviousOwner] = useState(owner)
  if (previousOwner !== owner) {
    setPreviousOwner(owner); setCancelled(false); setAuthorization(null); setBusy(false); setError('')
  }
  const cancelOriginal = useCallback(async (lifetime: AuthorizationLifetime) => {
    if (nativeFactory) await lifetime.native?.cancel()
    else await lifetime.owner.client.call('P-CONNECTION', 'prepareConnectionAction', { action: 'cancelAuthorization', connectionId: lifetime.owner.connectionId, authorizationOperationId: lifetime.operationId }, { expectedRevision: lifetime.owner.revision, expectedScopeKey: scope })
  }, [nativeFactory, scope])
  const cancel = async () => {
    const lifetime = activeAuthorization.current
    if (!lifetime || lifetime.owner !== owner) return
    lifetime.cancelRequested = true; setCancelled(true)
    if (!lifetime.started) { onClose(); return }
    setBusy(true)
    try { await cancelOriginal(lifetime); if (activeAuthorization.current === lifetime) onClose() }
    catch (cause) { if (activeAuthorization.current === lifetime) setError(cause instanceof ConnectivityClientError ? cause.code : 'AUTHORIZATION_CANCELLATION_UNCONFIRMED') }
    finally { if (activeAuthorization.current === lifetime) setBusy(false) }
  }
  const begin = async () => {
    const lifetime = activeAuthorization.current
    if (!lifetime || lifetime.owner !== owner) return
    lifetime.started = true; setBusy(true); setError('')
    try {
      const result = nativeFactory ? await (lifetime.native ??= nativeFactory(connection)).begin() : await owner.client.call<Authorization>('P-CONNECTION', 'prepareConnectionAction', { action: 'authorize', connectionId: owner.connectionId }, { operationId: lifetime.operationId, expectedRevision: owner.revision, expectedScopeKey: scope })
      if (activeAuthorization.current === lifetime && !lifetime.cancelRequested) setAuthorization(result)
    } catch (cause) { if (activeAuthorization.current === lifetime && !lifetime.cancelRequested) setError(cause instanceof ConnectivityClientError ? cause.code : 'AUTHORIZATION_UNCONFIRMED') }
    finally { if (activeAuthorization.current === lifetime) setBusy(false) }
  }
  useLayoutEffect(() => {
    const lifetime: AuthorizationLifetime = { owner, operationId: createRandomUuid(), native: null, started: false, cancelRequested: false }
    activeAuthorization.current = lifetime
    return () => {
      activeAuthorization.current = null
      if (lifetime.started && !lifetime.cancelRequested) void cancelOriginal(lifetime).catch(() => {})
    }
  }, [owner, cancelOriginal])
  return <section className="studio-card-spacing grid gap-3 rounded-lg border border-border bg-surface" aria-label={zh ? '应用授权' : 'Application authorization'}>
    <h3 className="text-base font-medium">{zh ? '应用授权' : 'Application authorization'} · {connection.label}</h3>
    <p className="text-sm text-text-secondary">{zh ? '授权会在所选来源的浏览器页面完成。完成后刷新，检查当前目标的授权状态。' : 'Complete authorization in the source browser page, then refresh to inspect the selected target.'}</p>
    {error && <details className="text-sm text-text-secondary"><summary>{zh ? '授权暂未确认，可核对后重试。' : 'Authorization is unconfirmed. Reconcile before retrying.'}</summary><code>{error}</code></details>}
    <div className="flex flex-wrap gap-2">
      {!authorization && <Button type="button" disabled={busy || cancelled} onClick={() => void begin()}>{zh ? '开始浏览器授权' : 'Start browser authorization'}</Button>}
      {authorization && <Button asChild><a href={authorization.authorizationUrl} target="_blank" rel="noopener noreferrer">{zh ? '在浏览器授权' : 'Authorize in browser'}</a></Button>}
      <Button variant="outline" type="button" disabled={busy} onClick={() => { onChanged(); onClose() }}>{zh ? '我已完成，刷新状态' : 'Refresh authorization status'}</Button>
      <Button variant="outline" type="button" onClick={() => void cancel()}>{zh ? '取消授权' : 'Cancel authorization'}</Button>
    </div>
  </section>
}
