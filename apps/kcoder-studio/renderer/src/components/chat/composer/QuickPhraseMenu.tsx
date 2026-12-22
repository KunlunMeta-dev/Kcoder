import { File, FileText, MessageSquareQuote, Search, Settings, X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { clientResourceUrl } from '@/lib/client-resource-url'
import { canOpenNativeWorkspacePathPicker } from '@/lib/native-workspace-path-picker'
import {
  calculateFloatingMenuHorizontalLayout,
  getFloatingMenuVisibleBounds,
  observeFloatingMenuLayout,
} from '@/lib/floating-menu'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo } from '@/lib/navigation'
import { getAppPreferences, updateAppPreferences, type QuickPhrase } from '@/host/appPreferences'
import { useQuickPhrases } from '@/hooks/useQuickPhrases'
import { useRetainedPageActive } from '@/components/layout/retainedPageState'

interface QuickPhraseMenuProps {
  disabled?: boolean
  compact?: boolean
  iconOnly?: boolean
  onSelect: (phrase: QuickPhrase) => void
  onDismiss?: () => void
  canUseGoal?: boolean
  canUsePlan?: boolean
}

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif'])

function fileName(path: string) {
  return path.split(/[\\/]/).pop() || path
}

function isImagePath(path: string) {
  const extension = path.split('.').pop()?.toLocaleLowerCase() ?? ''
  return IMAGE_EXTENSIONS.has(extension)
}

function StashThumbnail({ path }: { path: string }) {
  const url = clientResourceUrl(path)
  if (isImagePath(path) && url) {
    return (
      <img
        src={url}
        alt=""
        className="h-10 w-10 rounded-lg border border-border bg-muted object-cover"
      />
    )
  }
  return (
    <span className="flex h-10 w-10 items-center justify-center rounded-lg border border-border bg-muted text-text-muted">
      <File className="h-5 w-5" />
    </span>
  )
}

function StashCard({
  phrase,
  selected,
  deleteLabel,
  onHover,
  onSelect,
  onDelete,
}: {
  phrase: QuickPhrase
  selected: boolean
  deleteLabel: string
  onHover: (phrase: QuickPhrase | null) => void
  onSelect: () => void
  onDelete: () => void
}) {
  const paths = phrase.attachmentPaths ?? []
  const thumbnails = paths.slice(0, 3)
  return (
    <div
      role="option"
      aria-selected={selected}
      data-testid={`quick-phrase-stash-${phrase.id}`}
      onPointerEnter={() => onHover(phrase)}
      onPointerLeave={() => onHover(null)}
      className={`relative h-16 min-w-24 max-w-32 shrink-0 rounded-xl border ${selected ? 'border-foreground/15 bg-muted' : 'border-border hover:bg-muted'}`}
    >
      <button
        type="button"
        onFocus={() => onHover(phrase)}
        onBlur={() => onHover(null)}
        onClick={onSelect}
        className="flex h-full w-full items-center justify-center px-2 text-left"
      >
        {paths.length > 0 ? (
          <span className="relative flex h-11 min-w-12 items-center justify-center">
            {thumbnails.map((path, index) => (
              <span
                key={`${path}-${index}`}
                className="absolute"
                style={{ transform: `translateX(${(index - (thumbnails.length - 1) / 2) * 12}px)` }}
              >
                <StashThumbnail path={path} />
              </span>
            ))}
            {paths.length > 3 && (
              <span className="absolute -bottom-1 -right-1 rounded-full bg-foreground px-1.5 py-0.5 text-xs text-background">
                +{paths.length - 3}
              </span>
            )}
          </span>
        ) : (
          <span className="flex min-w-0 flex-col items-center gap-1">
            <MessageSquareQuote aria-hidden="true" className="h-5 w-5 text-text-muted" />
            <span className="max-w-24 truncate text-xs">{phrase.title}</span>
          </span>
        )}
      </button>
      <button
        type="button"
        data-testid={`quick-phrase-stash-delete-${phrase.id}`}
        aria-label={deleteLabel}
        title={deleteLabel}
        onClick={event => {
          event.stopPropagation()
          onDelete()
        }}
        className="absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded-full bg-background/90 text-text-muted shadow-sm hover:bg-muted hover:text-text-primary"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

function StashPreview({ phrase }: { phrase: QuickPhrase }) {
  const paths = phrase.attachmentPaths ?? []
  const imagePath = paths.find(path => isImagePath(path) && clientResourceUrl(path))
  return (
    <div
      data-testid="quick-phrase-stash-preview"
      className="absolute bottom-[calc(100%+0.5rem)] left-0 z-popover rounded-xl border border-border bg-background p-2 shadow-lg"
      style={{ width: '16rem', maxWidth: '100%' }}
    >
      {imagePath ? (
        <img
          src={clientResourceUrl(imagePath) ?? undefined}
          alt={fileName(imagePath)}
          className="max-h-48 w-full rounded-lg bg-muted object-contain"
        />
      ) : phrase.content ? (
        <div className="max-h-40 overflow-y-auto whitespace-pre-wrap text-sm">{phrase.content}</div>
      ) : (
        <FileText className="h-8 w-8 text-text-muted" />
      )}
      <div className="mt-2 truncate text-sm font-medium">{phrase.title}</div>
      {paths.length > 0 && (
        <div className="mt-1 space-y-0.5">
          {paths.slice(0, 4).map(path => (
            <div key={path} className="truncate text-xs text-text-muted">
              {fileName(path)}
            </div>
          ))}
          {paths.length > 4 && <div className="text-xs text-text-muted">+{paths.length - 4}</div>}
        </div>
      )}
    </div>
  )
}

export function QuickPhraseMenu({
  disabled, compact, iconOnly, onSelect, onDismiss, canUseGoal = true, canUsePlan = true,
}: QuickPhraseMenuProps) {
  const { t } = useTranslation('common')
  const phrases = useQuickPhrases()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [selectionError, setSelectionError] = useState<string | null>(null)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [previewedStash, setPreviewedStash] = useState<QuickPhrase | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const pageActive = useRetainedPageActive()

  const positionMenu = useCallback((menu: HTMLElement | null) => {
    const anchor = rootRef.current
    if (!anchor || !menu) return
    const rect = anchor.getBoundingClientRect()
    const visibleBounds = getFloatingMenuVisibleBounds(anchor, 8)
    const layout = calculateFloatingMenuHorizontalLayout({
      anchorRect: rect,
      containerLeft: 0,
      visibleBounds,
      preferredWidth: 416,
    })
    menu.style.left = `${layout.left}px`
    menu.style.width = `${layout.width}px`
    menu.style.bottom = `${window.innerHeight - rect.top + 8}px`
    menu.style.maxHeight = `${Math.max(0, rect.top - 16)}px`
  }, [])

  useEffect(() => {
    if (!pageActive) menuRef.current?.hidePopover?.()
  }, [pageActive])
  const labels = useMemo(() => ({
    normal: t('workbench.quick_phrase_mode_normal'),
    plan: t('workbench.quick_phrase_mode_plan'),
    goal: t('workbench.quick_phrase_mode_goal'),
    text: t('workbench.quick_phrase_text_only'),
  }), [t])
  const modeLabel = useCallback((mode: QuickPhrase['mode']) =>
    mode === 'goal' && !canUseGoal || mode === 'plan' && !canUsePlan
      ? labels.text : labels[mode], [labels, canUseGoal, canUsePlan])
  const filtered = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase()
    if (!normalized) return phrases
    return phrases.filter(item =>
      [item.title, item.content, labels[item.mode], modeLabel(item.mode)]
        .some(value => value.toLocaleLowerCase().includes(normalized))
    )
  }, [phrases, query, labels, modeLabel])
  const stashed = filtered.filter(item => item.id.startsWith('stash-'))
  const regular = filtered.filter(item => !item.id.startsWith('stash-'))
  const visiblePhrases = [...stashed, ...regular]

  useEffect(() => {
    if (!open) return
    inputRef.current?.focus()
    rootRef.current
      ?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')
      ?.scrollIntoView?.({ block: 'nearest' })
    const close = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [open, selectedIndex])

  useLayoutEffect(() => {
    if (!open) return
    const updateLayout = () => positionMenu(menuRef.current)
    updateLayout()
    return observeFloatingMenuLayout(rootRef.current, updateLayout)
  }, [open, positionMenu])

  const choose = (phrase: QuickPhrase) => {
    if (phrase.attachmentPaths?.length && !canOpenNativeWorkspacePathPicker()) {
      setSelectionError(t('workbench.quick_phrase_attachments_unavailable'))
      return
    }
    setSelectionError(null)
    onSelect(phrase)
    setOpen(false)
    setQuery('')
    setSelectedIndex(0)
  }

  const removeStash = async (phrase: QuickPhrase) => {
    try {
      const preferences = await getAppPreferences()
      await updateAppPreferences({
        quickPhrases: preferences.quickPhrases.filter(item => item.id !== phrase.id),
      })
      setPreviewedStash(current => (current?.id === phrase.id ? null : current))
    } catch (error) {
      console.error('[quick-phrases] failed to delete stash', error)
    }
  }

  const clearStash = async () => {
    try {
      const preferences = await getAppPreferences()
      await updateAppPreferences({
        quickPhrases: preferences.quickPhrases.filter(item => !item.id.startsWith('stash-')),
      })
      setPreviewedStash(null)
    } catch (error) {
      console.error('[quick-phrases] failed to clear stash', error)
    }
  }

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        data-testid="quick-phrase-button"
        data-composer-action
        title={t('workbench.quick_phrases', '快捷短语')}
        disabled={disabled}
        onClick={() => { setSelectionError(null); setOpen(value => !value) }}
        className={
          compact
            ? 'flex h-11 w-11 items-center justify-center rounded-full text-text-secondary hover:bg-muted disabled:opacity-40'
            : iconOnly
              ? 'flex h-8 w-8 items-center justify-center rounded-lg text-text-secondary hover:bg-muted disabled:opacity-40'
              : 'flex h-8 items-center gap-1.5 rounded-lg px-2 text-sm font-normal text-text-primary hover:bg-muted disabled:opacity-40'
        }
        aria-label={t('workbench.quick_phrases', '快捷短语')}
        aria-expanded={open}
      >
        <MessageSquareQuote aria-hidden="true" className="h-4 w-4 text-text-secondary" />
        {!compact && !iconOnly && (
          <span data-composer-label className="text-text-primary">
            {t('workbench.quick_phrases', '快捷短语')}
          </span>
        )}
      </button>
      {open && (
        <div
          ref={node => {
            menuRef.current = node
            node?.showPopover?.()
          }}
          popover="auto"
          onToggle={event => {
            if (event.newState === 'closed') setOpen(false)
          }}
          onBeforeToggle={event => {
            if (event.newState !== 'open') return
            positionMenu(event.currentTarget)
          }}
          data-testid="quick-phrase-menu"
          data-overlay-motion="popover"
          className="fixed inset-auto m-0 z-popover overflow-visible rounded-xl border border-border bg-background p-1.5 text-text-primary shadow-lg"
        >
          <div className="flex h-9 items-center gap-2 rounded-lg bg-muted/60 px-2">
            <Search className="h-4 w-4 text-text-muted" />
            <input
              ref={inputRef}
              data-testid="quick-phrase-search-input"
              value={query}
              onChange={event => {
                setQuery(event.target.value)
                setSelectedIndex(0)
              }}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing) return
                if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  menuRef.current?.hidePopover?.()
                  setOpen(false)
                  setQuery('')
                  setSelectedIndex(0)
                  if (onDismiss) onDismiss()
                  else rootRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
                  return
                }
                if (event.key === 'ArrowDown') {
                  event.preventDefault()
                  setSelectedIndex(index => Math.min(index + 1, visiblePhrases.length - 1))
                }
                if (event.key === 'ArrowUp') {
                  event.preventDefault()
                  setSelectedIndex(index => Math.max(index - 1, 0))
                }
                if (event.key === 'Enter' && visiblePhrases[selectedIndex]) {
                  event.preventDefault()
                  choose(visiblePhrases[selectedIndex])
                }
              }}
              placeholder={t('workbench.quick_phrases_search', '搜索快捷短语…')}
              className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-text-muted"
            />
          </div>
          {selectionError && (
            <div role="alert" data-testid="quick-phrase-selection-error" className="px-2 py-2 text-xs text-text-secondary">
              {selectionError}
            </div>
          )}
          {stashed.length > 0 && (
            <div className="relative mt-1 px-1 pt-2">
              {previewedStash && <StashPreview phrase={previewedStash} />}
              <div className="mb-1.5 flex items-center justify-between px-1">
                <span className="text-xs font-medium text-text-muted">
                  {t('workbench.quick_phrases_stash', '暂存区')}
                </span>
                <button
                  type="button"
                  data-testid="quick-phrase-stash-clear-button"
                  onClick={() => void clearStash()}
                  className="min-h-11 min-w-11 rounded-md px-1.5 py-0.5 text-xs text-text-muted hover:bg-muted hover:text-text-primary md:min-h-0 md:min-w-0"
                >
                  {t('workbench.quick_phrase_stash_clear', '清空')}
                </button>
              </div>
              <div
                data-testid="quick-phrase-stash-tray"
                role="listbox"
                className="flex gap-2 overflow-x-auto pb-2"
              >
                {stashed.map((phrase, index) => (
                  <StashCard
                    key={phrase.id}
                    phrase={phrase}
                    selected={selectedIndex === index}
                    deleteLabel={t('workbench.quick_phrase_stash_delete', '删除暂存项')}
                    onHover={setPreviewedStash}
                    onSelect={() => choose(phrase)}
                    onDelete={() => void removeStash(phrase)}
                  />
                ))}
              </div>
            </div>
          )}
          {stashed.length > 0 && regular.length > 0 && (
            <div className="border-t border-border px-2 pb-1 pt-2 text-xs font-medium text-text-muted">
              {t('workbench.quick_phrases', '快捷短语')}
            </div>
          )}
          <div role="listbox" className="max-h-64 overflow-y-auto">
            {regular.map((phrase, index) => (
              <button
                key={phrase.id}
                type="button"
                role="option"
                aria-selected={selectedIndex === stashed.length + index}
                data-testid={`quick-phrase-option-${phrase.id}`}
                onPointerEnter={() => setSelectedIndex(stashed.length + index)}
                onClick={() => choose(phrase)}
                className={`flex w-full items-start gap-2 rounded-lg px-2 py-2 text-left ${selectedIndex === stashed.length + index ? 'bg-muted' : 'hover:bg-muted'}`}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-normal">{phrase.title}</span>
                  <span className="block truncate text-xs text-text-muted">
                    {phrase.content ||
                      t('workbench.quick_phrase_attachment_count', '{{count}} 个附件', {
                        count: phrase.attachmentPaths?.length ?? 0,
                      })}
                  </span>
                </span>
                <span className="text-xs text-text-muted">
                  {modeLabel(phrase.mode)}
                </span>
              </button>
            ))}
            {visiblePhrases.length === 0 && (
              <div className="px-2 py-3 text-sm text-text-muted">
                {t('workbench.quick_phrases_empty', '没有匹配的快捷短语')}
              </div>
            )}
          </div>
          <button
            type="button"
            data-testid="manage-quick-phrases-button"
            onClick={() => {
              setOpen(false)
              navigateTo('/settings/personal/quick-phrases')
            }}
            className="mt-1 flex h-8 w-full items-center gap-2 border-t border-border px-2 pt-1 text-sm text-text-secondary hover:text-text-primary"
          >
            <Settings className="h-4 w-4" />
            {t('workbench.quick_phrases_manage', '管理快捷短语…')}
          </button>
        </div>
      )}
    </div>
  )
}
