import { useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, FileArchive, FileCode2, FileImage, FileSpreadsheet, FileText, Presentation } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import type { WorkspaceFileOpenOptions } from '@/types/workspace-files'
import { isHtmlFilePath } from './assistantMarkdownLinks'
import { usePersistentProcessingExpansion } from './blocks/processingExpansionState'
import type { GeneratedFileGroup } from './generatedFiles'

const collapsedRows = 2

function sizeLabel(size: number, language: string) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (size >= 1024 && i < units.length - 1) {
    size /= 1024
    i++
  }
  return size.toLocaleString(language, { maximumFractionDigits: 1 }) + ' ' + units[i]
}

function OutputIcon({ name }: { name: string }) {
  const [Icon, accent] = /\.(?:html?|xhtml|js|jsx|ts|tsx|vue|py|rs|json|css)$/i.test(name)
    ? [FileCode2, 'bg-violet-500']
    : /\.(?:xlsx?|csv|ods)$/i.test(name)
      ? [FileSpreadsheet, 'bg-emerald-600']
      : /\.(?:pptx?|odp)$/i.test(name)
        ? [Presentation, 'bg-orange-600']
        : /\.(?:png|jpe?g|svg|gif|webp)$/i.test(name)
          ? [FileImage, 'bg-indigo-500']
          : /\.(?:zip|7z|tar|gz)$/i.test(name)
            ? [FileArchive, 'bg-slate-500']
            : [FileText, /\.pdf$/i.test(name) ? 'bg-red-500' : 'bg-blue-500']
  return (
    <span className={`grid size-9 shrink-0 place-items-center rounded-lg text-white ${accent}`}>
      <Icon className="size-6" aria-hidden="true" />
    </span>
  )
}

export function GeneratedFileCards({ files, owner, expansionKey, onOpenFile }: GeneratedFileGroup & {
  expansionKey?: string
  onOpenFile: (path: string, options?: WorkspaceFileOpenOptions) => void
}) {
  const { t, i18n } = useTranslation('chat')
  const [expanded, setExpanded] = usePersistentProcessingExpansion(expansionKey)
  const gridId = useId()
  const gridRef = useRef<HTMLDivElement>(null)
  const [columns, setColumns] = useState(1)
  const canOverflow = files.length > collapsedRows
  useLayoutEffect(() => {
    const grid = gridRef.current
    if (!grid || !canOverflow) return
    // Measure the actual grid, including split panes and the user's font scale.
    const measure = () => {
      const [first, second] = grid.children
      if (first instanceof HTMLElement && second instanceof HTMLElement) {
        setColumns(first.offsetTop === second.offsetTop ? 2 : 1)
      }
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(grid)
    return () => observer.disconnect()
  }, [canOverflow])
  const visibleCount = columns * collapsedRows
  const duplicates = new Set<string>()
  const names = new Set<string>()
  for (const { name } of files) {
    if (names.has(name)) duplicates.add(name)
    names.add(name)
  }
  const visible = expanded ? files : files.slice(0, visibleCount)
  return (
    <section className="mt-3 min-w-0" data-testid="generated-file-cards" aria-label={t('generated_files.title')}>
      <div ref={gridRef} id={gridId} className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,max(16rem,calc(50%_-_0.375rem))),1fr))] gap-3">
        {visible.map(file => (
          <button
            key={file.path}
            type="button"
            data-testid="generated-file-card"
            title={file.relative}
            aria-label={t('codex_references.open_label', { path: file.relative })}
            className="flex min-h-16 min-w-0 items-center gap-3 rounded-2xl bg-muted px-4 py-3 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            onClick={() => onOpenFile(file.path, {
              generatedIn: owner,
              isDirectory: false,
              ...(isHtmlFilePath(file.path) ? { previewHtml: true } : {}),
            })}
          >
            <OutputIcon name={file.name} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-semibold text-text-primary">{file.name}</span>
              <span className="mt-0.5 block truncate text-xs text-text-secondary">
                {file.size !== undefined ? sizeLabel(file.size, i18n.language) : t('codex_references.preview_label')}
                {duplicates.has(file.name) ? ' · ' + file.relative : null}
              </span>
            </span>
          </button>
        ))}
      </div>
      {files.length > visibleCount && (
        <button type="button" data-testid="toggle-generated-file-cards" aria-controls={gridId}
          aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
          className="mt-1 flex min-h-11 w-full items-center justify-center gap-1 rounded-lg text-sm text-text-secondary hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary md:min-h-8">
          {expanded ? t('codex_references.show_less') : t('codex_references.show_more', { count: files.length - visibleCount })}
          {expanded ? <ChevronUp className="size-4" aria-hidden="true" /> : <ChevronDown className="size-4" aria-hidden="true" />}
        </button>
      )}
    </section>
  )
}
