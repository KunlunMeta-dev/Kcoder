import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { useTranslation } from '@/hooks/useTranslation'
import { knowledgeApi } from '@/kcoder/knowledgeApi'
import type { TeamNotebookSources } from '@/kcoder/gateway/runtime/teamWork'
import { KnowledgeServerSelectorDialog } from '@/features/knowledge-hub/KnowledgeServerSelector'
import {
  selectedKbCount,
  useKnowledgeServerAvailability,
} from '@/features/knowledge-hub/knowledgeServerSession'
import { actionClass } from './TeamUi'

type Props = {
  deviceId: string
  graphId: string
  current: () => boolean
  initial: TeamNotebookSources
  disabled: boolean
  onSave: (sources: TeamNotebookSources) => void
  onClose: () => void
}

export function ProjectNotebookSources({
  deviceId,
  graphId,
  current,
  initial,
  disabled,
  onSave,
  onClose,
}: Props) {
  const { t } = useTranslation('taskWorkspace')
  const [sources, setSources] = useState(initial)
  const [select, setSelect] = useState(false)
  const [libraries, setLibraries] = useState<{ id: string; name: string }[]>([])
  const [failed, setFailed] = useState(false)
  const [cursor, setCursor] = useState<string>()
  const [more, setMore] = useState<string>()
  const [owner] = useState(() => current)
  const target = {
    serverId: deviceId,
    taskId: null,
    threadId: null,
    ownerKey: graphId,
    isCurrent: owner,
  }
  const { availability } = useKnowledgeServerAvailability(target, true)
  useEffect(() => {
    if (!owner()) return
    const controller = new AbortController()
    const signal = controller.signal
    knowledgeApi
      .libraries(deviceId, cursor, 10, { signal })
      .then(page => {
        if (signal.aborted || !owner()) return
        setLibraries(old => [
          ...old,
          ...page.items.filter(l => !l.archived && !old.some(o => o.id === l.id)),
        ])
        setMore(page.nextAfterId ?? undefined)
      })
      .catch(() => {
        if (!signal.aborted && owner()) setFailed(true)
      })
    return () => controller.abort()
  }, [deviceId, cursor, owner])
  const available = !!availability?.supported && availability.connections.length > 0
  const wikiIds = sources.wikiLibraries
  const ids = new Map(libraries.map(l => [l.id, l.name]))
  for (const id of wikiIds) if (!ids.has(id)) ids.set(id, id)
  return (
    <fieldset
      className="space-y-3 rounded-xl border border-text-primary/10 p-4"
      disabled={disabled}
    >
      <legend className="px-1 text-sm font-medium">{t('team.notes.permissions')}</legend>
      <div className="flex flex-wrap gap-x-5 gap-y-2">
        {(['memberRead', 'memberWrite', 'published'] as const).map(key => (
          <label className="flex items-center gap-2 text-sm" key={key}>
            <Checkbox
              disabled={disabled || (key !== 'memberRead' && !sources.memberRead)}
              checked={sources[key]}
              onChange={event =>
                setSources({
                  ...sources,
                  [key]: event.currentTarget.checked,
                  ...(key === 'memberRead' && !event.currentTarget.checked
                    ? { memberWrite: false, published: false }
                    : {}),
                })
              }
            />
            {t('team.notes.' + key)}
          </label>
        ))}
      </div>
      <p className="text-sm text-text-secondary">{t('team.notes.sourceHint')}</p>
      <div className="space-y-2">
        <h4 className="text-sm font-medium">{t('team.notes.wiki')}</h4>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          {Array.from(ids, ([id, name]) => (
            <label className="flex min-w-0 items-center gap-2" key={id}>
              <Checkbox
                checked={wikiIds.includes(id)}
                disabled={disabled || (!wikiIds.includes(id) && wikiIds.length >= 8)}
                onChange={event =>
                  setSources({
                    ...sources,
                    wikiLibraries: event.currentTarget.checked
                      ? [...wikiIds, id]
                      : wikiIds.filter(i => i !== id),
                  })
                }
              />
              <span className="break-all">{name}</span>
            </label>
          ))}
          {(failed || ids.size === 0) && (
            <span className="text-text-muted">
              {t(failed ? 'team.notes.wikiError' : 'team.notes.noWiki')}
            </span>
          )}
          {more && more !== cursor && (
            <Button size="sm" variant="ghost" onClick={() => setCursor(more)}>
              {t('team.notes.more')}
            </Button>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Button
          size="sm"
          className={actionClass}
          variant="outline"
          disabled={!available || disabled}
          onClick={() => setSelect(true)}
        >
          {t('team.notes.server', { count: selectedKbCount(sources.serverScopes) })}
        </Button>
        {sources.serverScopes.length > 0 && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setSources({ ...sources, serverScopes: [] })}
          >
            {t('team.notes.unlink')}
          </Button>
        )}
        {!available && availability && (
          <span className="text-text-secondary">{t('team.notes.noServer')}</span>
        )}
      </div>
      {select && available && (
        <KnowledgeServerSelectorDialog
          project
          connections={availability.connections}
          initial={sources.serverScopes}
          target={target}
          onClose={() => setSelect(false)}
          onSaved={serverScopes => setSources({ ...sources, serverScopes })}
        />
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onClose}>
          {t('team.notes.cancel')}
        </Button>
        <Button size="sm" disabled={disabled} onClick={() => onSave(sources)}>
          {t('team.notes.saveSettings')}
        </Button>
      </div>
    </fieldset>
  )
}
