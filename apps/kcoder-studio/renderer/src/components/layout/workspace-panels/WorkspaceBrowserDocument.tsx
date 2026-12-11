import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'

export type WorkspaceBrowserDocumentState = { title: string } & (
  | { status: 'loading' }
  | { status: 'ready'; content: string }
  | { status: 'error'; message: string }
)

// The preview may execute document-local interactivity in an opaque origin.
// It cannot fetch from the Gateway, embed other pages, or submit form data.
const PREVIEW_POLICY = '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: blob:; font-src data:; base-uri \'none\'; form-action \'none\'">'

export function WorkspaceBrowserDocument({ document, onBrowse }: {
  document: WorkspaceBrowserDocumentState
  onBrowse?: () => void
}) {
  const { t } = useTranslation('common')
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-background" data-testid="workspace-browser-document">
      <header className="flex min-w-0 shrink-0 items-center gap-2 border-b border-border px-3 py-1">
        <span className="min-w-0 flex-1 truncate text-sm font-medium" title={document.title}>{document.title}</span>
        {onBrowse && <Button size="sm" variant="ghost" className="max-sm:min-h-11" onClick={onBrowse}>
          {t('workbench.browser_html_return_to_web')}
        </Button>}
      </header>
      {document.status === 'ready' ? (
        <iframe
          data-testid="workspace-browser-document-frame"
          title={document.title}
          srcDoc={PREVIEW_POLICY + document.content}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          className="min-h-0 min-w-0 flex-1 border-0 bg-white"
        />
      ) : document.status === 'loading' ? (
        <div role="status" className="p-3 text-sm text-text-secondary">{t('workbench.workspace_file_loading')}</div>
      ) : (
        <div role="alert" className="break-words p-3 text-sm text-text-secondary">{document.message}</div>
      )}
    </section>
  )
}
