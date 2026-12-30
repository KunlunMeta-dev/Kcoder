import { ArrowUpCircle, DatabaseSearch, LogIn, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { KnowledgeHubConnection } from '@/kcoder/knowledgeHubApi'
import { serverHostLabel } from './knowledgeHubFormat'

/**
 * No signed-in connection: only the server prerequisite and the connect action.
 * No list skeletons, placeholder data or disabled knowledge actions are shown.
 */
export function KnowledgeHubGate({
  signedOut,
  onConnect,
  onSignIn,
  onRemove,
}: {
  signedOut: KnowledgeHubConnection[]
  onConnect: () => void
  onSignIn: (connection: KnowledgeHubConnection) => void
  onRemove: (connection: KnowledgeHubConnection) => void
}) {
  const { t } = useTranslation('knowledgeHub')
  return (
    <section
      data-testid="knowledge-hub-gate"
      className="mx-auto flex w-full max-w-[480px] flex-1 flex-col items-center justify-center gap-4 px-5 py-10 text-center"
    >
      <DatabaseSearch aria-hidden="true" className="size-7 text-text-secondary" />
      <div className="space-y-2">
        <h2 className="heading-sm">{t('gate.title')}</h2>
        <p className="text-sm text-text-secondary">{t('gate.description')}</p>
        <p className="text-sm text-text-muted">{t('gate.wikiHint')}</p>
      </div>
      <Button type="button" variant="primary" data-testid="knowledge-hub-connect" onClick={onConnect}>
        {t('gate.connect')}
      </Button>
      {signedOut.length > 0 && (
        <div className="mt-4 w-full text-left" data-testid="knowledge-hub-signed-out">
          <h3 className="mb-1 px-3 text-xs text-text-muted">{t('gate.signedOut')}</h3>
          <ul className="space-y-1">
            {signedOut.map(connection => (
              <li
                key={connection.connectionId}
                className="flex min-h-10 items-center gap-2 rounded-lg px-3 py-1.5 hover:bg-surface"
              >
                <span className="min-w-0 flex-1 truncate text-sm">
                  {serverHostLabel(connection.baseUrl)} · {connection.principal.login}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="max-md:min-h-11"
                  onClick={() => onSignIn(connection)}
                >
                  <LogIn aria-hidden="true" />
                  {t('gate.signIn')}
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="h-8 w-8 max-md:h-11 max-md:w-11"
                  aria-label={t('switcher.remove')}
                  title={t('switcher.remove')}
                  onClick={() => onRemove(connection)}
                >
                  <Trash2 aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

/** Older targets keep the entry visible but explain the upgrade instead of an empty state. */
export function KnowledgeHubUpgradeRequired() {
  const { t } = useTranslation('knowledgeHub')
  return (
    <section
      data-testid="knowledge-hub-upgrade"
      className="mx-auto flex w-full max-w-[480px] flex-1 flex-col items-center justify-center gap-3 px-5 py-10 text-center"
    >
      <ArrowUpCircle aria-hidden="true" className="size-7 text-text-secondary" />
      <p className="text-sm text-text-secondary">{t('errors.upgradeRequired')}</p>
    </section>
  )
}
