import { useMemo, useState } from 'react'
import { WorkspaceFilePreview } from '@/components/layout/workspace-panels/WorkspaceFilePreview'
import { useTranslation } from '@/hooks/useTranslation'
import { workspaceExternalFileExtension } from '../../../shared/workspaceFileFormats.mjs'
import type { ExternalFilePreview } from './externalFileOpen'

type ExternalTextFile = Exclude<ExternalFilePreview, { kind: 'document' }>
type TextViewProps = { file: ExternalTextFile; content: string }

const playlistLimit = 256
const notebookLimit = 128
const ignoreRetry = () => undefined

function SourcePreview({ file, content }: TextViewProps) {
  const source = useMemo(() => ({
    name: file.name,
    path: file.path,
    content,
    editable: false,
    revision: '',
    truncated: false,
    size: new TextEncoder().encode(content).byteLength,
  }), [file.name, file.path, content])

  return <WorkspaceFilePreview file={source} loading={false} onRetry={ignoreRetry} sourceOnly />
}

function SvgPreview({ file, content }: TextViewProps) {
  const [failedContent, setFailedContent] = useState<string | null>(null)
  const image = useMemo(() => `data:image/svg+xml,${encodeURIComponent(content)}`, [content])
  if (failedContent === content) return <SourcePreview file={file} content={content} />

  // The image context renders SVG without script execution, interactivity, or external resources.
  return (
    <div className="flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-auto rounded-lg bg-surface p-4">
      <img
        src={image}
        alt={file.name}
        draggable={false}
        referrerPolicy="no-referrer"
        className="max-h-full max-w-full object-contain"
        onError={() => setFailedContent(content)}
      />
    </div>
  )
}

function playlistEntries(content: string) {
  const lines = content.split(/\r?\n/).map(line => line.trim())
  if (lines.find(Boolean) !== '#EXTM3U') return []

  const entries: Array<{ uri: string; title: string; seconds: number | null }> = []
  let title = ''
  let seconds: number | null = null
  for (const line of lines) {
    const interval = /^#EXTINF:(\d+(?:\.\d+)?),(.*)$/.exec(line)
    if (interval) {
      seconds = Number(interval[1])
      title = interval[2].trim()
    } else if (line && !line.startsWith('#')) {
      entries.push({ uri: line, title, seconds })
      title = ''
      seconds = null
      if (entries.length > playlistLimit) break
    }
  }
  return entries
}

function PlaylistPreview({ file, content }: TextViewProps) {
  const { t } = useTranslation('common')
  const entries = useMemo(() => playlistEntries(content), [content])
  if (!entries.length) return <SourcePreview file={file} content={content} />

  return (
    <section className="min-h-0 min-w-0 flex-1 overflow-auto">
      <ol aria-label={file.name} className="divide-y divide-border rounded-lg border border-border">
        {entries.slice(0, playlistLimit).map(({ uri, title, seconds }, index) => (
          <li key={index} className="flex items-start justify-between gap-3 px-3 py-2 text-sm">
            <div className="min-w-0">
              {title && <p className="break-words font-medium text-text-primary">{title}</p>}
              <p className="break-all font-mono text-text-secondary">{uri}</p>
            </div>
            {seconds !== null && Number.isFinite(seconds) && (
              <span className="shrink-0 tabular-nums text-text-secondary">{seconds} s</span>
            )}
          </li>
        ))}
      </ol>
      {entries.length > playlistLimit && (
        <p className="px-3 py-2 text-sm text-text-secondary">
          {t('workbench.external_file_preview_partial', { count: playlistLimit })}
        </p>
      )}
    </section>
  )
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function notebookText(value: unknown): string {
  if (typeof value === 'string') return value
  return Array.isArray(value) && value.every(line => typeof line === 'string') ? value.join('') : ''
}

function notebookOutput(value: unknown): string {
  const output = object(value)
  switch (output?.output_type) {
    case 'stream':
      return notebookText(output.text)
    case 'display_data':
    case 'execute_result':
      return notebookText(object(output.data)?.['text/plain'])
    case 'error':
      return [notebookText(output.ename), notebookText(output.evalue)].filter(Boolean).join(': ')
    default:
      return ''
  }
}

function NotebookPreview({ file, content }: TextViewProps) {
  const { t } = useTranslation('common')
  const notebook = useMemo(() => {
    try {
      const parsed = object(JSON.parse(content))
      if (parsed?.nbformat !== 4 || !Array.isArray(parsed.cells)) return null
      const cells = parsed.cells.slice(0, notebookLimit).flatMap(value => {
        const cell = object(value)
        if (!cell || !['code', 'markdown', 'raw'].includes(String(cell.cell_type))) return []
        const outputs = cell.cell_type === 'code' && Array.isArray(cell.outputs)
          ? cell.outputs.map(notebookOutput).filter(Boolean)
          : []
        return [{ source: notebookText(cell.source), outputs }]
      })
      return { cells, partial: parsed.cells.length > notebookLimit }
    } catch {
      return null
    }
  }, [content])
  if (!notebook?.cells.length) return <SourcePreview file={file} content={content} />

  return (
    <section aria-label={file.name} className="min-h-0 min-w-0 flex-1 space-y-3 overflow-auto">
      {notebook.cells.map(({ source, outputs }, index) => (
        <div key={index} className="rounded-lg border border-border bg-surface">
          <pre className="whitespace-pre-wrap break-words px-3 py-2 font-mono text-sm text-text-primary">{source}</pre>
          {outputs.length > 0 && (
            <div className="border-t border-border bg-background px-3 py-2 text-sm text-text-secondary">
              <p className="font-medium">{t('workbench.external_file_notebook_output')}</p>
              <pre className="whitespace-pre-wrap break-words font-mono">{outputs.join('\n')}</pre>
            </div>
          )}
        </div>
      ))}
      {notebook.partial && (
        <p className="px-3 py-2 text-sm text-text-secondary">
          {t('workbench.external_file_preview_partial', { count: notebookLimit })}
        </p>
      )}
    </section>
  )
}

export function ExternalTextPreview({ file, content, sourceOnly = false }: TextViewProps & { sourceOnly?: boolean }) {
  switch (sourceOnly ? '' : workspaceExternalFileExtension(file.name)) {
    case 'svg':
      return <SvgPreview file={file} content={content} />
    case 'm3u8':
      return <PlaylistPreview file={file} content={content} />
    case 'ipynb':
      return <NotebookPreview file={file} content={content} />
    default:
      return <SourcePreview file={file} content={content} />
  }
}
