import { usePageSurfaceTransition } from '@/components/layout/pageTransitionAnimation'
import { WorkspacePageHeader } from '@/components/layout/WorkspacePageHeader'
import { currentHostDeviceId } from '@/features/runtime-target/currentHostTarget'
import { downloadLink } from '@/kcoder/downloadLink'
import { WikiArchiveTransfer } from './WikiArchiveTransfer'
import { WikiLibraryCreate } from './WikiLibraryCreate'
import { exportMarkdownZip, importMarkdownZip } from './wikiMarkdownBundle'
import { WikiError } from './WikiError'
import { WikiLibraryRename } from './WikiLibraryRename'
import { KnowledgeContents } from './KnowledgeContents'
import { WikiManagedKnowledge } from './WikiManagedKnowledge'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Plus,
  RefreshCw,
  LibraryBig,
  Monitor,
  NotebookTabs,
  Pencil,
  Archive,
  ArchiveRestore,
  MoreHorizontal,
  Download,
  Upload,
  Trash2,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { PageContent } from '@/components/ui/page-content'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { workbenchModelTarget } from '@/features/workbench/workbenchModelTarget'
import { useTranslation } from '@/hooks/useTranslation'
import { usePluginTargetScope } from '@/kcoder/usePluginTargetScope'
import { knowledgeApi, type WikiLibrary } from '@/kcoder/knowledgeApi'
import {
  WikiLibraryLifecycleDialog,
  type WikiLibraryLifecycleAction,
} from './WikiLibraryLifecycleDialog'

export type WikiWorkspaceSection = 'library' | 'memory'

export function KnowledgeWorkspace({
  initialSection = 'library',
}: { initialSection?: WikiWorkspaceSection } = {}) {
  const { t } = useTranslation('knowledge')
  const { state } = useWorkbench()
  const target = workbenchModelTarget(state)
  const [requested, setRequested] = useState<string | null>(null)
  const [section, setSection] = useState<WikiWorkspaceSection>(initialSection)
  const sectionPanel = usePageSurfaceTransition<HTMLDivElement>(section)
  const [previousInitial, setPreviousInitial] = useState(initialSection)
  if (previousInitial !== initialSection) {
    setPreviousInitial(initialSection)
    setSection(initialSection)
  }
  const serverId = state.devices.some(device => device.device_id === requested)
    ? requested!
    : currentHostDeviceId(state.devices) || ''
  const scope = usePluginTargetScope(serverId)
  const workspacePath = serverId === target?.deviceId ? target.workspacePath : undefined
  const sections: WikiWorkspaceSection[] = ['library', 'memory']
  const owner = JSON.stringify([scope.key, workspacePath])
  const [visited, setVisited] = useState({
    owner,
    sections: [initialSection] as WikiWorkspaceSection[],
  })
  if (visited.owner !== owner || !visited.sections.includes(section))
    setVisited({
      owner,
      sections: visited.owner === owner ? [...visited.sections, section] : [section],
    })
  const openedSections = visited.owner === owner ? visited.sections : [section]
  const chooseSection = (next: WikiWorkspaceSection) => {
    setSection(next)
    setVisited(current => ({ owner, sections: Array.from(new Set([...current.sections, next])) }))
  }
  return (
    <main
      data-testid="knowledge-workspace"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background text-text-primary"
    >
      <WorkspacePageHeader
        title={t('title')}
        backLabel={t('back')}
        backTestId="knowledge-back"
        actions={
          <>
            {' '}
            <SettingsSelect
              density="compact"
              icon={<Monitor />}
              aria-label={t('targetRequired')}
              data-testid="knowledge-target"
              value={serverId}
              onChange={event => setRequested(event.target.value)}
            >
              {state.devices.map(device => (
                <option key={device.device_id} value={device.device_id}>
                  {device.name}
                </option>
              ))}
            </SettingsSelect>{' '}
          </>
        }
      />
      <nav
        role="tablist"
        aria-label={t('workspaceTabs')}
        className="mx-auto my-4 inline-flex shrink-0 gap-1 self-center rounded-2xl border border-border/70 bg-surface/60 p-1"
      >
        {sections.map(value => (
          <Button
            key={value}
            id={`wiki-workspace-tab-${value}`}
            role="tab"
            aria-selected={section === value}
            aria-controls={`wiki-workspace-panel-${value}`}
            tabIndex={section === value ? 0 : -1}
            variant="ghost"
            className={
              section === value
                ? 'min-h-11 min-w-28 rounded-xl bg-background font-medium shadow-sm ring-1 ring-border/40 hover:bg-background'
                : 'min-h-11 min-w-28 rounded-xl text-text-secondary'
            }
            data-testid={`wiki-workspace-tab-${value}`}
            onClick={() => chooseSection(value)}
            onKeyDown={event => {
              const index = sections.indexOf(value)
              const next =
                event.key === 'ArrowRight'
                  ? sections[(index + 1) % sections.length]
                  : event.key === 'ArrowLeft'
                    ? sections[(index + sections.length - 1) % sections.length]
                    : event.key === 'Home'
                      ? sections[0]
                      : event.key === 'End'
                        ? sections.at(-1)
                        : undefined
              if (next) {
                event.preventDefault()
                chooseSection(next)
                document.getElementById(`wiki-workspace-tab-${next}`)?.focus()
              }
            }}
          >
            {t(`workspaceSections.${value}`)}
          </Button>
        ))}
      </nav>
      {serverId ? (
        <>
          {sections
            .filter(value => value === section || openedSections.includes(value))
            .map(value => (
              <div
                key={`${owner}:${value}`}
                id={`wiki-workspace-panel-${value}`}
                ref={section === value ? sectionPanel : undefined}
                role="tabpanel"
                aria-labelledby={`wiki-workspace-tab-${value}`}
                hidden={section !== value}
                className={section === value ? 'flex min-h-0 min-w-0 flex-1 flex-col' : 'hidden'}
              >
                {value === 'library' ? (
                  <KnowledgeLibrary serverId={serverId} isCurrent={scope.isCurrent} />
                ) : (
                  <WikiManagedKnowledge
                    serverId={serverId}
                    workspacePath={workspacePath}
                    section={value}
                  />
                )}
              </div>
            ))}
        </>
      ) : (
        <p>{t('targetRequired')}</p>
      )}
    </main>
  )
}

function KnowledgeLibrary({ serverId, isCurrent }: { serverId: string; isCurrent: () => boolean }) {
  type LibraryView = 'active' | 'archived' | 'trash'
  const { t } = useTranslation('knowledge')
  const [retrievalEnabled, setRetrievalEnabled] = useState(false)
  const [organizationEnabled, setOrganizationEnabled] = useState(false)
  const [evidenceImportSupported, setEvidenceImportSupported] = useState(false)
  const canImportEvidence = organizationEnabled || (retrievalEnabled && evidenceImportSupported)
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [libraries, setLibraries] = useState<WikiLibrary[]>([])
  const [trashLibraries, setTrashLibraries] = useState<WikiLibrary[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [busy, setBusy] = useState(true)
  const [next, setNext] = useState<string | null>(null)
  const [trashNext, setTrashNext] = useState<string | null>(null)
  const [view, setView] = useState<LibraryView>('active')
  const viewRef = useRef(view)
  useLayoutEffect(() => {
    viewRef.current = view
  }, [view])
  const [lifecycleAction, setLifecycleAction] =
    useState<WikiLibraryLifecycleAction | null>(null)
  const trashRevision = useRef(0)
  const revision = useRef(0)
  const markdownPicker = useRef<HTMLInputElement>(null)
  const [contentRevision, setContentRevision] = useState(0)
  const [archiveMode, setArchiveMode] = useState<'export' | 'import' | null>(null)
  const menu = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      if (
        menu.current?.open &&
        event.target instanceof Node &&
        !menu.current.contains(event.target)
      )
        menu.current.open = false
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && menu.current?.open) {
        menu.current.open = false
        menu.current.querySelector('summary')?.focus()
      }
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [])
  const [creating, setCreating] = useState(false)
  const reloadTrash = useCallback(async (afterId?: string, append = false) => {
    const attempt = ++trashRevision.current
    setBusy(true)
    try {
      const list = await knowledgeApi.trashLibraries(serverId, afterId)
      if (!isCurrent() || attempt !== trashRevision.current) return
      setTrashLibraries(current =>
        append
          ? Array.from(new Map([...current, ...list.items].map(item => [item.id, item])).values())
          : list.items
      )
      setTrashNext(list.nextAfterId ?? null)
      if (viewRef.current === 'trash') {
        if (!append)
          setSelected(current =>
            list.items.some(item => item.id === current) ? current : (list.items[0]?.id ?? null)
          )
        setError('')
      }
    } catch (cause) {
      if (isCurrent() && attempt === trashRevision.current && viewRef.current === 'trash')
        setError(String(cause instanceof Error ? cause.message : cause))
    } finally {
      if (isCurrent() && attempt === trashRevision.current) setBusy(false)
    }
  }, [serverId, isCurrent])
  const reload = useCallback(async () => {
    const attempt = ++revision.current
    setBusy(true)
    try {
      const status = await knowledgeApi.status(serverId)
      if (!isCurrent() || attempt !== revision.current) return
      setError('')
      setEnabled(status.enabled)
      setRetrievalEnabled(status.retrievalEnabled ?? status.enabled)
      setOrganizationEnabled(status.organizationEnabled ?? status.enabled)
      setEvidenceImportSupported(status.evidenceImportSupported === true)
      if (status.enabled) {
        const [list, selection] = await Promise.all([
          knowledgeApi.libraries(serverId),
          knowledgeApi.defaultLibrary(serverId),
        ])
        if (selection.libraryId && !list.items.some(item => item.id === selection.libraryId)) {
          const selectedLibrary = await knowledgeApi.library(serverId, selection.libraryId)
          if (!selectedLibrary.archived && !selectedLibrary.deletedAtMs) list.items.unshift(selectedLibrary)
        }
        if (!isCurrent() || attempt !== revision.current) return
        setLibraries(list.items)
        setNext(list.nextAfterId ?? null)
        setSelected(current => viewRef.current === 'trash'
          ? current
          : (
          current && list.items.some(item => item.id === current && !item.archived)
            ? current
            : selection.libraryId && list.items.some(item => item.id === selection.libraryId && !item.archived)
            ? selection.libraryId
            : (list.items.find(item => !item.archived)?.id ?? null)
          )
        )
      } else {
        setLibraries([])
        setSelected(null)
        setNext(null)
      }
    } catch (cause) {
      if (isCurrent() && attempt === revision.current)
        setError(String(cause instanceof Error ? cause.message : cause))
    } finally {
      if (isCurrent() && attempt === revision.current) setBusy(false)
    }
  }, [serverId, isCurrent])
  useEffect(() => {
    if (view !== 'trash') return
    let active = true
    queueMicrotask(() => {
      if (active) void reloadTrash()
    })
    return () => { active = false }
  }, [view, reloadTrash])
  useEffect(() => {
    const lifetime = revision
    let active = true
    queueMicrotask(() => {
      if (active) void reload()
    })
    return () => {
      active = false
      ++lifetime.current
    }
  }, [reload])
  const mutate = async (
    operation: () => Promise<unknown>,
    after?: (result: unknown) => void,
    refreshTrash = false
  ) => {
    setBusy(true)
    setError('')
    ++revision.current
    try {
      const result = await operation()
      if (isCurrent()) {
        await reload()
        if (view === 'trash' && !after) await reloadTrash()
        after?.(result)
      }
    } catch (cause) {
      if (isCurrent()) {
        const message = String(cause instanceof Error ? cause.message : cause)
        if (refreshTrash) {
          await reload()
          await reloadTrash()
        }
        setError(message)
        setBusy(false)
      }
    }
  }
  const visibleLibraries =
    view === 'trash'
      ? trashLibraries
      : libraries.filter(library => (view === 'archived' ? library.archived : !library.archived))
  const selectedLibrary = visibleLibraries.find(library => library.id === selected) ?? null
  const purgeAfter = selectedLibrary?.purgeAfterMs ?? null
  const [purgeClock, setPurgeClock] = useState(Date.now)
  useEffect(() => {
    if (view !== 'trash' || purgeAfter === null || purgeClock >= purgeAfter) return
    const delay = Math.max(0, Math.min(purgeAfter - Date.now(), 2_147_483_647))
    const timer = setTimeout(() => setPurgeClock(Date.now()), delay)
    return () => clearTimeout(timer)
  }, [view, purgeAfter, purgeClock])
  const purgeAvailable = Boolean(
    selectedLibrary?.purgePending || (purgeAfter !== null && purgeClock >= purgeAfter)
  )
  const changeView = (nextView: LibraryView) => {
    setView(nextView)
    const choices =
      nextView === 'trash'
        ? trashLibraries
        : libraries.filter(library => (nextView === 'archived' ? library.archived : !library.archived))
    setSelected(current =>
      choices.some(library => library.id === current) ? current : (choices[0]?.id ?? null)
    )
  }
  const embeddedLibraryToolbar = view === 'active' && selectedLibrary !== null
  const libraryToolbar = (
    <div className={`flex min-w-0 max-w-full flex-wrap items-center ${embeddedLibraryToolbar ? 'justify-end gap-2' : 'justify-between gap-3'}`}>
      <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t('libraryViews')}>
        {(['active', 'archived', 'trash'] as const).map(value => (
          <Button
            key={value}
            type="button"
            size={embeddedLibraryToolbar ? 'sm' : undefined}
            className={embeddedLibraryToolbar ? 'max-md:min-h-11' : undefined}
            aria-pressed={view === value}
            variant={view === value ? 'secondary' : 'ghost'}
            data-testid={`knowledge-view-${value}`}
            onClick={() => changeView(value)}
          >
            {t(`libraryView.${value}`)}
          </Button>
        ))}
      </div>
      <div className={`flex min-w-0 max-w-full flex-wrap items-center justify-end ${embeddedLibraryToolbar ? 'gap-2' : 'gap-3'}`}>
      {visibleLibraries.length > 0 ? (
        <SettingsSelect
          density="compact"
          className="max-w-full"
          surfaceClassName={embeddedLibraryToolbar ? 'max-w-32' : undefined}
          title={embeddedLibraryToolbar ? selectedLibrary?.name : undefined}
          icon={<LibraryBig />}
          data-testid="knowledge-library-picker"
          aria-label={t('selectLibrary')}
          value={selected ?? ''}
          disabled={busy}
          onChange={event => {
            const library = visibleLibraries.find(item => item.id === event.target.value)
            if (!library || busy) return
            if (view !== 'active') setSelected(library.id)
            else void mutate(async () => {
              const attempt = revision.current
              const result = await knowledgeApi.selectLibrary(serverId, library.id)
              if (result?.libraryId !== library.id) throw new Error(t('selectionUnconfirmed'))
              if (isCurrent() && attempt === revision.current && viewRef.current === 'active')
                setSelected(library.id)
            })
          }}
        >
          {visibleLibraries.map(library => (
            <option key={library.id} value={library.id}>
              {library.name}
              {library.purgePending ? ` · ${t('purgePending')}` : ''}
            </option>
          ))}
        </SettingsSelect>
      ) : (
        <span className="sr-only">{selectedLibrary?.name}</span>
      )}
      {selectedLibrary && view !== 'trash' && (
        <details ref={menu} className="studio-disclosure-menu relative">
          <summary
            aria-label={t('wikiActions')}
            data-testid="knowledge-library-actions"
            className="flex size-10 cursor-pointer list-none items-center justify-center rounded-xl border border-border/60 hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus max-md:min-h-11 max-md:min-w-11"
          >
            <MoreHorizontal className="size-4" />
          </summary>
          <div
            onClick={event => {
              if (
                event.target instanceof Element &&
                event.target.closest('button') &&
                menu.current
              ) {
                menu.current.open = false
                menu.current.querySelector('summary')?.focus()
              }
            }}
            className="absolute right-0 top-11 z-20 max-h-[60vh] w-56 overflow-y-auto rounded-xl border border-border/60 bg-background p-1.5 shadow-lg"
          >
            <Button
              size="sm"
              variant="ghost"
              className="w-full justify-start"
              disabled={busy}
              data-testid="wiki-archive-export"
              onClick={() => setArchiveMode('export')}
            >
              <Download />
              {t('exportArchive')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="w-full justify-start"
              disabled={busy || !organizationEnabled}
              onClick={() => {
                if (organizationEnabled) setArchiveMode('import')
              }}
              data-testid="wiki-archive-import"
            >
              <Upload />
              {t('importArchive')}
            </Button>

            <Button
              size="sm"
              variant="ghost"
              className="w-full justify-start"
              disabled={busy}
              onClick={() =>
                void mutate(async () => {
                  const bundle = await knowledgeApi.exportArchive(
                    serverId,
                    selected!,
                    isCurrent,
                    true
                  )
                  const blob = await exportMarkdownZip(bundle)
                  if (!isCurrent()) return
                  const url = URL.createObjectURL(blob)
                  const link = document.createElement('a')
                  link.href = url
                  link.download = 'wiki-markdown.zip'
                  downloadLink(link)
                  setTimeout(() => URL.revokeObjectURL(url), 1000)
                })
              }
            >
              <Download />
              {t('exportMarkdown')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="w-full justify-start"
              disabled={
                busy ||
                !organizationEnabled ||
                selectedLibrary.archived
              }
              onClick={() => {
                if (organizationEnabled) markdownPicker.current?.click()
              }}
            >
              <Upload />
              {t('importMarkdown')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="w-full justify-start"
              data-testid="wiki-rename"
              disabled={busy || !organizationEnabled}
              onClick={() => setRenaming(true)}
            >
              <Pencil />
              {t('renameWiki')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="w-full justify-start"
              disabled={busy || !organizationEnabled || selectedLibrary.archived}
              onClick={() => void mutate(() => knowledgeApi.reindex(serverId, selected!))}
            >
              <RefreshCw />
              {t('rebuildIndex')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="w-full justify-start"
              data-testid="wiki-archive"
              disabled={busy}
              onClick={() => {
                if (selectedLibrary.archived) {
                  void mutate(
                    () => knowledgeApi.archive(serverId, selectedLibrary, false),
                    result => {
                      const restoredLibrary = result as WikiLibrary
                      setLibraries(current => [
                        restoredLibrary,
                        ...current.filter(item => item.id !== restoredLibrary.id),
                      ])
                      setView('active')
                      setSelected(restoredLibrary.id)
                    }
                  )
                } else {
                  setLifecycleAction('archive')
                }
              }}
            >
              {selectedLibrary.archived ? (
                <ArchiveRestore />
              ) : (
                <Archive />
              )}
              {t(
                selectedLibrary.archived
                  ? 'restoreWiki'
                  : 'archiveWiki'
              )}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="w-full justify-start text-destructive"
              disabled={busy}
              data-testid="wiki-move-to-trash"
              onClick={() => setLifecycleAction('trash')}
            >
              <Trash2 />
              {t('moveLibraryToTrash')}
            </Button>
          </div>
        </details>
      )}
      {view === 'active' && <Button
        size="sm"
        className="max-md:min-h-11"
        data-testid="knowledge-create"
        disabled={busy || !canImportEvidence}
        onClick={() => setCreating(true)}
      >
        <Plus />
        {t('create')}
      </Button>}
      {view === 'active' && !visibleLibraries.length && (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy || !organizationEnabled}
          onClick={() => {
            if (organizationEnabled) setArchiveMode('import')
          }}
          data-testid="wiki-archive-import"
        >
          <Upload />
          {t('importArchive')}
        </Button>
      )}
      {view !== 'trash' && next && (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            void knowledgeApi
              .libraries(serverId, next)
              .then(list => {
                if (isCurrent()) {
                  setLibraries(current =>
                    Array.from(
                      new Map([...current, ...list.items].map(item => [item.id, item])).values()
                    )
                  )
                  setNext(list.nextAfterId ?? null)
                }
              })
              .catch(cause => {
                if (isCurrent()) setError(String(cause instanceof Error ? cause.message : cause))
              })
              .finally(() => {
                if (isCurrent()) setBusy(false)
              })
          }}
        >
          {t('more')}
        </Button>
      )}
      {view === 'trash' && trashNext && (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => void reloadTrash(trashNext, true)}
        >
          {t('more')}
        </Button>
      )}
      </div>
    </div>
  )
  const confirmLifecycleAction = () => {
    if (!lifecycleAction || !selectedLibrary) return
    const action = lifecycleAction
    const library = selectedLibrary
    if (action === 'archive') {
      void mutate(
        () => knowledgeApi.archive(serverId, library, true),
        result => {
          const archivedLibrary = result as WikiLibrary
          setLibraries(current => [
            archivedLibrary,
            ...current.filter(item => item.id !== archivedLibrary.id),
          ])
          setLifecycleAction(null)
          setView('archived')
          setSelected(archivedLibrary.id)
        }
      )
    } else if (action === 'trash') {
      void mutate(
        () => knowledgeApi.trashLibrary(serverId, library, true),
        result => {
          const trashedLibrary = result as WikiLibrary
          setTrashLibraries(current => [
            trashedLibrary,
            ...current.filter(item => item.id !== trashedLibrary.id),
          ])
          setLifecycleAction(null)
          setView('trash')
          setSelected(library.id)
        },
        true
      )
    } else {
      void mutate(
        () => knowledgeApi.purgeLibrary(serverId, library),
        () => {
          setLifecycleAction(null)
          setTrashLibraries(current => current.filter(item => item.id !== library.id))
          setSelected(current =>
            current === library.id
              ? (trashLibraries.find(item => item.id !== library.id)?.id ?? null)
              : current
          )
        },
        true
      )
    }
  }
  return (
    <div
      data-testid="knowledge-scroll"
      className="studio-page-gutter min-h-0 flex-1 overflow-y-auto py-5"
    >
      <PageContent data-testid="knowledge-content" className="flex flex-col">
        <section
          data-testid="knowledge-space-hero"
          className="studio-card-spacing mb-4 grid shrink-0 gap-6 rounded-2xl border border-border/70 bg-background lg:grid-cols-2"
        >
          <div className="studio-card-inset flex min-w-0 items-center gap-6 rounded-xl bg-surface/60">
            <span
              aria-hidden="true"
              className="flex size-32 shrink-0 items-center justify-center rounded-3xl bg-muted/70 text-text-primary max-sm:size-20"
            >
              <NotebookTabs className="size-24 max-sm:size-14" strokeWidth={1.4} />
            </span>
            <div className="min-w-0">
              <h2 className="heading-lg font-semibold tracking-tight">{t('yourWikis')}</h2>
              <p className="mt-3 text-base leading-relaxed text-text-secondary">{t('spaceHint')}</p>
            </div>
          </div>
          <div className="flex min-w-0 items-center py-3">
            <div className="min-w-0 flex-1 space-y-5">
              <div className="flex items-start justify-between gap-5">
                <div>
                  <p className="text-base font-medium">{t('retrieval')}</p>
                  <p
                    id="wiki-retrieval-help"
                    className="mt-1 text-sm leading-relaxed text-text-secondary"
                  >
                    {t('retrievalDescription')}
                  </p>
                </div>
                <Switch
                  size="sm"
                  className="data-[state=checked]:bg-text-primary [&>span]:bg-background"
                  data-testid="knowledge-retrieval-enabled"
                  aria-label={t('retrievalToggle')}
                  aria-describedby="wiki-retrieval-help"
                  checked={retrievalEnabled}
                  disabled={busy || enabled === null}
                  onCheckedChange={value =>
                    void mutate(() =>
                      knowledgeApi.configureMode(serverId, 'retrievalEnabled', value)
                    )
                  }
                />
              </div>
              <div className="flex items-start justify-between gap-5">
                <div>
                  <p className="text-base font-medium">{t('organization')}</p>
                  <p
                    id="wiki-organization-help"
                    className="mt-1 text-sm leading-relaxed text-text-secondary"
                  >
                    {t('organizationDescription')}
                  </p>
                </div>
                <Switch
                  size="sm"
                  className="data-[state=checked]:bg-text-primary [&>span]:bg-background"
                  data-testid="knowledge-organization-enabled"
                  aria-label={t('organizationToggle')}
                  aria-describedby="wiki-organization-help"
                  checked={organizationEnabled}
                  disabled={busy || enabled === null}
                  onCheckedChange={value =>
                    void mutate(() =>
                      knowledgeApi.configureMode(serverId, 'organizationEnabled', value)
                    )
                  }
                />
              </div>
            </div>
          </div>
        </section>
        {error && (
          <WikiError
            error={error}
            onReload={() => void (view === 'trash' ? reloadTrash() : reload())}
            reloading={busy}
          />
        )}
        {creating && (
          <WikiLibraryCreate
            serverId={serverId}
            isCurrent={isCurrent}
            onClose={() => setCreating(false)}
            onCreated={() => {
              setCreating(false)
              setBusy(true)
              void reload()
            }}
          />
        )}
        {enabled === false && (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto pb-12 text-center">
            <div className="mb-7 flex size-16 shrink-0 items-center justify-center rounded-2xl border border-border/60 bg-surface/50 text-text-secondary shadow-sm">
              <LibraryBig className="size-7" strokeWidth={1.4} />
            </div>
            <h2 className="heading-base">{t('welcomeTitle')}</h2>
            <p className="mt-3 max-w-sm text-sm leading-relaxed text-text-secondary">
              {t('enableHint')}
            </p>
            <Button
              className="mt-7 min-h-11 px-6"
              data-testid="knowledge-enable"
              disabled={busy}
              onClick={() => void mutate(() => knowledgeApi.configure(serverId, true))}
            >
              {t('bothModes')}
            </Button>
            <Button variant="outline" className="mt-2 min-h-11 px-6" disabled={busy} data-testid="knowledge-retrieval-only"
              onClick={() => void mutate(() => knowledgeApi.configureMode(serverId,'retrievalEnabled',true))}>
              {t('onlySearch')}
            </Button>
            <p className="mt-4 max-w-sm text-xs leading-relaxed text-text-muted">
              {t('disabledHint')}
            </p>
          </div>
        )}
        <input
          ref={markdownPicker}
          type="file"
          accept=".zip"
          className="hidden"
          aria-label={t('importMarkdown')}
          onChange={event => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (!file || !selected) return
            void mutate(async () => {
              const bundle = await importMarkdownZip(file)
              if (!isCurrent()) return
              await knowledgeApi.importMarkdown(serverId, selected, bundle, isCurrent)
              if (isCurrent()) setContentRevision(value => value + 1)
            })
          }}
        />
        {enabled && (
          <>
            {(view !== 'active' || !selectedLibrary) && libraryToolbar}
            {view === 'trash' && selectedLibrary ? (
              <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-start justify-center gap-4 py-8 text-text-secondary">
                <Trash2 className="size-8 text-text-muted" />
                <h2 className="heading-base text-text-primary">{selectedLibrary.name}</h2>
                <p>
                  {selectedLibrary.purgePending ? t('purgePendingHint') : t('libraryTrashHint')}
                </p>
                {selectedLibrary.purgePending ? (
                  <p className="text-sm">{t('purgePendingRetry')}</p>
                ) : purgeAfter !== null && !purgeAvailable ? (
                  <p className="text-sm">
                    {t('purgeAvailableAt', {
                      date: new Date(purgeAfter).toLocaleString(),
                    })}
                  </p>
                ) : (
                  <p className="text-sm">{t('purgeReady')}</p>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    disabled={busy || selectedLibrary.purgePending}
                    data-testid="wiki-restore-from-trash"
                    onClick={() =>
                      void mutate(
                        () => knowledgeApi.trashLibrary(serverId, selectedLibrary, false),
                        result => {
                          const restoredLibrary = result as WikiLibrary
                          setLibraries(current => [
                            restoredLibrary,
                            ...current.filter(item => item.id !== restoredLibrary.id),
                          ])
                          setTrashLibraries(current =>
                            current.filter(item => item.id !== restoredLibrary.id)
                          )
                          setView(restoredLibrary.archived ? 'archived' : 'active')
                          setSelected(restoredLibrary.id)
                        },
                        true
                      )
                    }
                  >
                    <ArchiveRestore />
                    {t('restoreLibrary')}
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={busy || !purgeAvailable}
                    data-testid="wiki-purge-library"
                    onClick={() => setLifecycleAction('purge')}
                  >
                    <Trash2 />
                    {selectedLibrary.purgePending ? t('retryPurge') : t('purgeLibrary')}
                  </Button>
                </div>
              </div>
            ) : view === 'trash' ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 pb-12 text-center">
                <Trash2 className="mb-2 size-8 text-text-muted" strokeWidth={1.25} />
                <h3 className="heading-base">{t('emptyTrash')}</h3>
              </div>
            ) : view === 'archived' && selectedLibrary ? (
              <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-start justify-center gap-4 py-8 text-text-secondary">
                <Archive className="size-8 text-text-muted" />
                <h2 className="heading-base text-text-primary">{selectedLibrary.name}</h2>
                <p>{t('archiveHint')}</p>
                <Button
                  variant="outline"
                  disabled={busy}
                  data-testid="wiki-restore-archive"
                  onClick={() =>
                    void mutate(
                      () => knowledgeApi.archive(serverId, selectedLibrary, false),
                      result => {
                        const restoredLibrary = result as WikiLibrary
                        setLibraries(current => [
                          restoredLibrary,
                          ...current.filter(item => item.id !== restoredLibrary.id),
                        ])
                        setView('active')
                        setSelected(restoredLibrary.id)
                      }
                    )
                  }
                >
                  <ArchiveRestore />
                  {t('restoreWiki')}
                </Button>
              </div>
            ) : view === 'archived' ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 pb-12 text-center">
                <Archive className="mb-2 size-8 text-text-muted" strokeWidth={1.25} />
                <h3 className="heading-base">{t('emptyArchived')}</h3>
              </div>
            ) : selectedLibrary ? (
              <KnowledgeContents
                key={`${selectedLibrary.id}:${contentRevision}`}
                libraryId={selectedLibrary.id}
                serverId={serverId}
                isCurrent={isCurrent}
                actions={libraryToolbar}
                canRetrieve={retrievalEnabled}
                canOrganize={organizationEnabled && !busy}
                canImportEvidence={canImportEvidence && !selectedLibrary.archived}
                evidenceImportSupported={evidenceImportSupported}
                importControlsDisabled={busy}
              />
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 pb-12 text-center">
                <NotebookTabs className="mb-2 size-8 text-text-muted" strokeWidth={1.25} />
                <h3 className="heading-base">{t('emptyTitle')}</h3>
                <p className="max-w-sm text-sm leading-relaxed text-text-secondary">{t('empty')}</p>
              </div>
            )}
          </>
        )}
        {archiveMode && (archiveMode === 'import' || selected) && (
          <WikiArchiveTransfer
            serverId={serverId}
            libraryId={selected ?? undefined}
            mode={archiveMode}
            isCurrent={isCurrent}
            onClose={() => setArchiveMode(null)}
            onImported={library => {
              setLibraries(current => [library, ...current.filter(item => item.id !== library.id)])
              // Importing a backup does not silently replace the target's existing default Wiki.
              setSelected(current => current ?? library.id)
            }}
          />
        )}
        {renaming && selectedLibrary && view === 'active' && (
          <WikiLibraryRename
            library={selectedLibrary}
            serverId={serverId}
            isCurrent={isCurrent}
            onClose={() => setRenaming(false)}
            onSaved={value =>
              setLibraries(current =>
                current.map(library => (library.id === value.id ? value : library))
              )
            }
          />
        )}
        {lifecycleAction && selectedLibrary && (
          <WikiLibraryLifecycleDialog
            key={`${lifecycleAction}:${selectedLibrary.id}`}
            action={lifecycleAction}
            library={selectedLibrary}
            pending={busy}
            onClose={() => setLifecycleAction(null)}
            onConfirm={confirmLifecycleAction}
          />
        )}
      </PageContent>
    </div>
  )
}
