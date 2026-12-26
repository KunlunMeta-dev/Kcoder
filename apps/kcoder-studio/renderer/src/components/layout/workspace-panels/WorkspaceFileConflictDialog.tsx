import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import { copyTextToClipboard } from '@/lib/clipboard'
import { useRetainedPageActive } from '../retainedPageState'
import { useWorkbenchPaneActive } from '../workbenchPaneStack'

export function WorkspaceFileConflictDialog({
  name,
  draft,
  loading,
  error,
  onCancel,
  onReload,
}: {
  name: string
  draft: string
  loading: boolean
  error: string | null
  onCancel: () => void
  onReload: () => void
}) {
  const { t } = useTranslation('common')
  const activePane = useWorkbenchPaneActive()
  const activePage = useRetainedPageActive()
  const [copy, setCopy] = useState<'idle' | 'pending' | 'copied' | 'failed'>('idle')
  const copyDraft = async () => {
    setCopy('pending')
    try {
      await copyTextToClipboard(draft)
      setCopy('copied')
    } catch {
      setCopy('failed')
    }
  }
  return (
    <ModalDialog
      testId="workspace-file-conflict-dialog"
      hidden={!activePane || !activePage}
      title={t('workbench.workspace_file_reload_title')}
      closeLabel={t('workbench.close_dialog')}
      onClose={onCancel}
    >
      <p className="mt-3 break-words text-sm text-text-secondary">
        {t('workbench.workspace_file_reload_description', { name })}
      </p>
      {copy === 'copied' && (
        <p role="status" className="mt-2 text-sm text-text-secondary">
          {t('workbench.workspace_file_draft_copied')}
        </p>
      )}
      {copy === 'failed' && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {t('workbench.workspace_file_draft_copy_failed')}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 break-words text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button
          variant="ghost"
          className="max-md:min-h-11"
          onClick={onCancel}
          data-testid="workspace-file-conflict-cancel"
        >
          {t('workbench.cancel')}
        </Button>
        <Button
          variant="secondary"
          className="max-md:min-h-11"
          onClick={() => void copyDraft()}
          disabled={loading}
          pending={copy === 'pending'}
          data-testid="workspace-file-conflict-copy"
        >
          {t('workbench.workspace_file_copy_draft')}
        </Button>
        <Button
          variant="destructive"
          className="max-md:min-h-11"
          onClick={onReload}
          disabled={copy === 'pending'}
          pending={loading}
          pendingLabel={t('workbench.workspace_file_preview_loading')}
          data-testid="workspace-file-conflict-confirm"
        >
          {t('workbench.workspace_file_discard_reload')}
        </Button>
      </div>
    </ModalDialog>
  )
}
