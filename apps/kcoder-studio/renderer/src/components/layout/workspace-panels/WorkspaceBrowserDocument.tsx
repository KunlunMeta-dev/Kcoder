import { Button } from '@/components/ui/button'
import { PreviewSaveAs } from '@/components/common/PreviewSaveAs'
import { useTranslation } from '@/hooks/useTranslation'
import { createRandomUuid } from '@/lib/random-id'
import { useMemo } from 'react'
import type { HtmlMediaReader } from '@/lib/workspace-html-media'
import { WorkspaceHtmlPreview } from './WorkspaceHtmlPreview'

export type WorkspaceBrowserDocumentState = { title: string } & (
  | { status: 'loading' }
  | { status: 'ready'; content: string; readMedia?: HtmlMediaReader }
  | { status: 'error'; message: string; retry?: () => void }
)

export function WorkspaceBrowserDocument({ document, onBrowse, hideHeader, onAgent }: {
  onAgent?: () => void
  document: WorkspaceBrowserDocumentState
  onBrowse?: () => void
  hideHeader?: boolean
}) {
  const { t } = useTranslation('common')
  const content = document.status === 'ready' ? document.content : undefined
  const readMedia = document.status === 'ready' ? document.readMedia : undefined
  const preview = useMemo(() => content === undefined ? null : {
    id: createRandomUuid(), content, readMedia, title: document.title,
  }, [content, readMedia, document.title])
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-background" data-testid="workspace-browser-document">
      {!hideHeader && <header className="flex min-w-0 shrink-0 items-center gap-2 border-b border-border px-3 py-1">
        <span className="min-w-0 flex-1 truncate text-sm font-medium" title={document.title}>{document.title}</span>
        {document.status === 'ready' && <PreviewSaveAs
          name={/\.(?:html?|xhtml)$/i.test(document.title) ? document.title : (document.title || 'preview') + '.html'}
          content={document.content} />}
        {onBrowse && <Button size="sm" variant="ghost" className="max-sm:min-h-11" onClick={onBrowse}>
          {t('workbench.browser_html_return_to_web')}
        </Button>}
      </header>}
      {preview ? (
        <WorkspaceHtmlPreview onAgent={onAgent} key={preview.id} previewId={preview.id} title={document.title} content={preview.content} readMedia={preview.readMedia} />
      ) : document.status === 'loading' ? (
        <div role="status" className="p-3 text-sm text-text-secondary">{t('workbench.workspace_file_loading')}</div>
      ) : (
        <div role="alert" className="break-words p-3 text-sm text-text-secondary">
          {document.status === 'error' && document.message}
          {document.status === 'error' && document.retry && (
            <Button size="sm" variant="ghost" className="ml-2 max-sm:min-h-11" onClick={document.retry}>
              {t('workbench.workspace_file_retry')}
            </Button>
          )}
        </div>
      )}
    </section>
  )
}
