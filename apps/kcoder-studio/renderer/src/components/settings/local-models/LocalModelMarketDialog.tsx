import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Download, FileUp, Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import type { LocalModelsController } from '@/features/local-models/useLocalModels'
import type { LocalModelCustomResolution, LocalModelDownloadPreview, LocalModelMarketPage, LocalModelView } from '@/kcoder/localModels'
import { IconSelect, InputWithIcon } from '../settings-ui'
import { AlertLine } from './LocalModelsParts'
import { formatBytes, type LocalModelsText } from './localModelsFormat'

export function LocalModelMarketDialog({ controller, text, writeBlocked, onClose, onPreview }: {
  controller: LocalModelsController
  text: LocalModelsText
  writeBlocked: boolean
  onClose: () => void
  onPreview: (preview: LocalModelDownloadPreview, model: LocalModelView) => void
}) {
  const { searchMarket, resolveMarketRepo, prepareMarketDownload } = controller.actions
  const [input, setInput] = useState('')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState<LocalModelMarketPage | null>(null)
  const [initialLoading, setInitialLoading] = useState(true)
  const [repo, setRepo] = useState<string | null>(null)
  const [resolution, setResolution] = useState<LocalModelCustomResolution | null>(null)
  const [mmproj, setMmproj] = useState('')
  const [requestedFile, setRequestedFile] = useState('')
  const [notice, setNotice] = useState<'installed' | 'downloading' | null>(null)
  const opened = useRef(true)
  const firstPage = useRef<Promise<LocalModelMarketPage | undefined> | null>(null)
  const searchPending = controller.isPending('market-search', 'market-search')

  useEffect(() => {
    opened.current = true
    return () => { opened.current = false }
  }, [])

  // Reuse the initial request across effect replays. A previous dialog's
  // in-flight search must finish before a reopened dialog requests its page.
  useEffect(() => {
    if (!initialLoading || (!firstPage.current && searchPending)) return
    let active = true
    firstPage.current ??= searchMarket('')
    void firstPage.current.then(result => {
      if (!active) return
      if (result) setPage(current => current ?? result)
      setInitialLoading(false)
    })
    return () => { active = false }
  }, [initialLoading, searchMarket, searchPending])

  const searching = initialLoading || searchPending
  const resolving = controller.isPending('market-resolve', 'market-repo')
  const preparing = controller.isPending('market-prepare', 'market-download')
  const busy = searching || resolving || preparing
  const models = resolution?.candidates.filter(candidate => candidate.role === 'model') ?? []
  const projectors = resolution?.candidates.filter(candidate => candidate.role === 'mmproj' && candidate.shards === 1) ?? []
  const counts = new Intl.NumberFormat(text.language)

  const search = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    const nextQuery = input.trim()
    setQuery(nextQuery)
    setRepo(null)
    setResolution(null)
    setRequestedFile('')
    setNotice(null)
    setPage(null)
    const result = await searchMarket(nextQuery)
    if (opened.current && result) setPage(result)
  }

  const loadMore = async () => {
    if (!page?.nextToken || busy) return
    const result = await searchMarket(query, page.nextToken)
    if (!opened.current || !result) return
    const seen = new Set(page.entries.map(entry => entry.repo.toLowerCase()))
    setPage({ ...result, entries: [...page.entries, ...result.entries.filter(entry => !seen.has(entry.repo.toLowerCase()))] })
  }

  const select = async (value: string) => {
    if (busy) return
    setRepo(value)
    setResolution(null)
    setMmproj('')
    setRequestedFile('')
    setNotice(null)
    const result = await resolveMarketRepo(value)
    if (opened.current && result) setResolution(result)
  }

  const prepare = async (file: string) => {
    if (!resolution || busy || writeBlocked) return
    setRequestedFile(file)
    setNotice(null)
    const result = await prepareMarketDownload({ token: resolution.token, file, mmproj: mmproj || null })
    if (!opened.current || !result) return
    if (result.kind === 'preview') onPreview(result.preview, result.model)
    else setNotice(result.kind)
  }

  return (
    <ModalDialog title={text.l('market.title')} testId="local-models-market-dialog" wide pending={preparing} closeLabel={text.l('action.close')} onClose={onClose}>
      <form className="mt-4 flex items-end gap-2 max-sm:flex-col max-sm:items-stretch" onSubmit={event => void search(event)}>
        <label className="min-w-0 flex-1 text-sm">
          {text.l('market.searchLabel')}
          <InputWithIcon icon={<Search className="size-4" />} type="search" textSize="sm" value={input} maxLength={128}
            placeholder={text.l('market.searchPlaceholder')} data-testid="local-models-market-query" onChange={event => setInput(event.target.value)} />
        </label>
        <Button type="submit" size="sm" variant="outline" disabled={resolving || preparing} pending={searching} data-testid="local-models-market-search">
          {text.l('market.search')}
        </Button>
      </form>
      <div className="mt-4 grid min-w-0 gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
        <section className="min-w-0 space-y-2" aria-label={text.l('market.results')}>
          <p className="text-xs text-text-secondary">{text.l('market.sortedByDownloads')}{page?.source === 'hf-mirror' ? ` · ${text.l('market.mirror')}` : ''}</p>
          {controller.errors['market-search'] ? <AlertLine>{text.errorText(controller.errors['market-search'])}</AlertLine> : null}
          {searching ? <p role="status" className="text-sm text-text-secondary">{text.l('market.loading')}</p> : null}
          {!searching && page?.entries.length === 0 ? <p className="text-sm text-text-secondary">{text.l('market.empty')}</p> : null}
          <div className="max-h-96 space-y-1 overflow-auto" data-testid="local-models-market-results">
            {page?.entries.map(entry => (
              <Button key={entry.repo} type="button" variant={repo === entry.repo ? 'secondary' : 'ghost'} size="sm"
                className="min-h-10 w-full justify-between gap-2 px-2 text-left max-md:min-h-11" disabled={busy}
                aria-pressed={repo === entry.repo} data-testid="local-models-market-repo" onClick={() => void select(entry.repo)}>
                <span className="min-w-0 truncate" title={entry.repo}>{entry.repo}</span>
                {entry.downloads !== null ? <span className="shrink-0 text-xs text-text-secondary">{text.l('market.downloadCount', { n: counts.format(entry.downloads) })}</span> : null}
              </Button>
            ))}
          </div>
          {page?.nextToken ? <Button size="sm" variant="outline" disabled={busy} data-testid="local-models-market-more" onClick={() => void loadMore()}>{text.l('market.more')}</Button> : null}
        </section>

        <section className="min-w-0 space-y-3 rounded-xl border border-border/60 p-3" aria-label={text.l('market.files')}>
          {!repo ? <p className="text-sm text-text-secondary">{text.l('market.chooseRepo')}</p> : null}
          {repo ? (
            <div className="flex min-w-0 items-center gap-2">
              <h3 className="min-w-0 flex-1 truncate text-sm font-medium" title={repo}>{repo}</h3>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void select(repo)}>{text.l('action.refresh')}</Button>
            </div>
          ) : null}
          {resolving ? <p role="status" className="text-sm text-text-secondary">{text.l('market.resolving')}</p> : null}
          {controller.errors['market-repo'] ? <AlertLine>{text.errorText(controller.errors['market-repo'])}</AlertLine> : null}
          {resolution?.license ? <p className="text-xs text-text-secondary">{text.l('market.license', { license: resolution.license })}</p> : null}
          {resolution && !models.length ? <p className="text-sm text-text-secondary">{text.l('custom.noFiles')}</p> : null}
          {projectors.length && models.length ? (
            <label className="block text-sm">
              {text.l('custom.mmproj')}
              <IconSelect icon={<FileUp className="size-4" />} textSize="sm" disabled={preparing} value={mmproj}
                data-testid="local-models-market-mmproj" onChange={event => { setMmproj(event.target.value); setNotice(null); setRequestedFile('') }}>
                <option value="">{text.l('custom.noMmproj')}</option>
                {projectors.map(item => <option key={item.name} value={item.name}>{item.name} · {formatBytes(item.size)}</option>)}
              </IconSelect>
            </label>
          ) : null}
          <div className="max-h-80 space-y-1 overflow-auto">
            {models.map(item => (
              <div key={item.name} className="flex min-w-0 items-center gap-2 rounded-lg border border-border/60 px-2 py-1.5" data-testid="local-models-market-file">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-mono text-xs" title={item.name}>{item.name}</p>
                  <p className="text-xs text-text-secondary">{formatBytes(item.size)}{item.shards > 1 ? ` · ${text.l('custom.shards', { n: item.shards })}` : ''}</p>
                </div>
                <Button size="sm" variant="outline" disabled={writeBlocked || busy} pending={preparing && requestedFile === item.name}
                  data-testid="local-models-market-download" onClick={() => void prepare(item.name)}>
                  <Download aria-hidden="true" />{text.l('action.download')}
                </Button>
              </div>
            ))}
          </div>
          {notice ? <p role="status" className="text-sm text-text-secondary">{text.l(`market.${notice}`)}</p> : null}
          {requestedFile && controller.errors['market-download'] ? <AlertLine>{text.errorText(controller.errors['market-download'])}</AlertLine> : null}
        </section>
      </div>
    </ModalDialog>
  )
}
