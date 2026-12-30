import { useMemo, useState } from 'react'
import { BookOpenCheck, Building2, ClipboardList, DatabaseZap, KeyRound, Network, Server, UserRound, UsersRound } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import type { KnowledgeHubCapabilities, KnowledgeHubConnection, KnowledgeHubKnowledgeBase } from '@/kcoder/knowledgeHubApi'
import { knowledgeConsoleApi, type KnowledgeConsoleApi } from '@/kcoder/knowledgeHubConsole'
import { cn } from '@/lib/utils'
import { classifyKnowledgeHubFailure } from './knowledgeHubErrors'
import { isUnknownOutcome } from './knowledgeHubWrite'
import { KnowledgeHubAccessAdmin } from './KnowledgeHubAccessAdmin'
import { KnowledgeHubAccountAdmin } from './KnowledgeHubAccountAdmin'
import { KnowledgeHubModelAdmin } from './KnowledgeHubModelAdmin'
import { KnowledgeHubServerAdmin } from './KnowledgeHubServerAdmin'
import { KnowledgeHubUserAdmin } from './KnowledgeHubUserAdmin'
import { KnowledgeHubPolicyAdmin } from './KnowledgeHubPolicyAdmin'

const icons = {
  account: UserRound, workspace: Building2, users: UsersRound, departments: Network,
  grants: KeyRound, policy: BookOpenCheck, models: DatabaseZap, system: Server, audit: ClipboardList,
}
type Section = keyof typeof icons

interface Props {
  serverId: string
  connection: KnowledgeHubConnection
  capabilities: KnowledgeHubCapabilities | null
  kb: KnowledgeHubKnowledgeBase | null
  onRefresh: () => void
}

export function KnowledgeHubConsole({ serverId, connection, capabilities, kb, onRefresh }: Props) {
  const { t } = useTranslation('knowledgeHub')
  const forced = connection.principal.mustChangePassword
  const [open, setOpen] = useState(false)
  const [choice, setChoice] = useState<Section>('account')
  const [unconfirmed, setUnconfirmed] = useState(false)
  const api = useMemo<KnowledgeConsoleApi>(() => {
    const client = knowledgeConsoleApi(serverId, connection, key => capabilities?.operations[key]?.supported === true)
    return {
      ...client, refresh: onRefresh,
      async write<T>(action: string, input?: Record<string, unknown>) {
        try {
          return await client.write<T>(action, input)
        } catch (cause) {
          const failure = classifyKnowledgeHubFailure(cause)
          if (isUnknownOutcome(failure) || failure.kind === 'unknown' || failure.kind === 'operationInProgress') {
            // Drop the editor and any credentials. Reopening reads the server before another submission.
            setUnconfirmed(true)
          }
          throw cause
        }
      },
    }
  }, [serverId, connection, capabilities, onRefresh])
  if (unconfirmed) {
    return (
      <section className="flex flex-wrap items-center justify-between gap-3 p-4" role="alert">
        <p className="flex-1 text-sm text-text-secondary">{t('console.unconfirmed')}</p>
        <Button size="sm" variant="outline" onClick={() => {
          onRefresh()
          setUnconfirmed(false)
        }}>{t('console.check')}</Button>
      </section>
    )
  }
  if (forced) {
    return (
      <section className="mx-auto w-full max-w-lg overflow-auto p-5" data-testid="knowledge-hub-forced-password"
        aria-label={t('console.password')}>
        <KnowledgeHubAccountAdmin api={api} onRefresh={onRefresh} />
      </section>
    )
  }
  const admin = connection.principal.role === 'admin'
  const current = connection.workspaces.find(row => row.id === connection.activeWorkspaceId)
  const owner = admin || current?.role === 'owner'
  const canManage = kb?.access.canManage && kb.workspaceId === connection.activeWorkspaceId && kb.status !== 'deleting'
  const allowed: Record<Section, boolean> = {
    account: true,
    workspace: owner && api.supports('workspaces'),
    users: admin || (owner && api.supports('workspaces')),
    departments: Boolean(current) && api.supports('departments'),
    grants: Boolean(canManage && api.supports('acl')),
    policy: Boolean(canManage && api.supports('kb.write')),
    models: admin && api.supports('models'),
    system: admin,
    audit: admin,
  }
  const selected = allowed[choice] ? choice : 'account'
  const sections = (Object.keys(icons) as Section[]).filter(key => allowed[key])
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 px-4 py-2">
        <span className="min-w-0 truncate text-sm text-text-secondary">
          {current?.name || connection.principal.displayName}
        </span>
        <Button type="button" size="sm" variant="outline" data-testid="knowledge-hub-console-open" onClick={() => setOpen(true)}>
          <UserRound className="mr-1.5 size-4" aria-hidden="true" />
          {t('console.title')}
        </Button>
      </div>
      {open && (
        <ModalDialog title={t('console.title')} testId="knowledge-hub-console" wide
          className="h-[min(80dvh,48rem)] max-w-6xl overflow-hidden [scrollbar-gutter:auto] max-md:h-[calc(100dvh-2rem)]"
          onClose={() => setOpen(false)} closeLabel={t('actions.close')}>
          {/* Keep the centered dialog and its navigation fixed while section data loads. */}
          <div className="mt-4 grid min-h-0 flex-1 grid-cols-1 grid-rows-[auto_minmax(0,1fr)] gap-5 md:grid-cols-[11rem_minmax(0,1fr)] md:grid-rows-1">
            <nav aria-label={t('console.title')} className="flex min-h-0 min-w-0 gap-1 overflow-x-auto md:flex-col md:overflow-y-auto md:border-r md:border-border/60 md:pr-3">
              {sections.map(key => {
                const Icon = icons[key]
                return (
                  <button key={key} type="button" aria-current={key === selected ? 'page' : undefined}
                    data-testid={`knowledge-console-${key}`} onClick={() => setChoice(key)}
                    className={cn('flex min-h-11 shrink-0 items-center gap-2 whitespace-nowrap rounded-lg px-3 text-left text-sm font-medium md:min-h-9 md:whitespace-normal',
                      key === selected ? 'bg-surface text-text-primary' : 'text-text-secondary hover:bg-surface')}>
                    <Icon className="size-4 shrink-0" aria-hidden="true" />
                    {t(`console.sections.${key}`)}
                  </button>
                )
              })}
            </nav>
            <section key={selected} aria-label={t(`console.sections.${selected}`)}
              className="min-h-0 min-w-0 overflow-y-auto pr-1 [scrollbar-gutter:stable]">
              {(selected === 'grants' || selected === 'policy') && kb && (
                <p className="mb-4 break-words text-sm font-medium">{t('console.currentKb', { name: kb.name })}</p>
              )}
              {selected === 'account' && <KnowledgeHubAccountAdmin api={api} onRefresh={onRefresh} />}
              {selected === 'users' && <KnowledgeHubUserAdmin api={api} />}
              {(selected === 'grants' || selected === 'departments') && <KnowledgeHubAccessAdmin api={api} section={selected} kbId={kb?.id} />}
              {(selected === 'system' || selected === 'audit') && <KnowledgeHubServerAdmin api={api} section={selected} />}
              {(selected === 'workspace' || selected === 'policy') && <KnowledgeHubPolicyAdmin api={api} kb={kb ?? undefined} section={selected} />}
              {selected === 'models' && <KnowledgeHubModelAdmin api={api} />}
            </section>
          </div>
        </ModalDialog>
      )}
    </>
  )
}
