import { FileText } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useRetainedPageActive } from '@/components/layout/retainedPageState'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import { isKCoderGatewayPage } from '@/kcoder/gatewayRpc'
import { getAttachmentTextPreview } from '@/lib/attachments'
import { openLocalFile } from '@/lib/local-terminal'
import { invoke } from '@/lib/runtime-commands'
import type { Attachment } from '@/types/api'

type TextAttachmentOwner = {
  deviceId: string
  workspacePath: string
  threadId: string
  path: string
  mimeType: string
  fileSize: number
  filename: string
}

function textAttachmentOwner(attachment: Attachment, path: string | undefined): TextAttachmentOwner | null {
  if (!path || !isKCoderGatewayPage() || !attachment.runtime_device_id ||
      !attachment.runtime_workspace_path || !attachment.runtime_thread_id) return null
  return {
    deviceId: attachment.runtime_device_id,
    workspacePath: attachment.runtime_workspace_path,
    threadId: attachment.runtime_thread_id,
    path,
    mimeType: attachment.mime_type,
    fileSize: attachment.file_size,
    filename: attachment.filename,
  }
}

function TextAttachmentPreview({ owner, onClose }: { owner: TextAttachmentOwner; onClose: () => void }) {
  const { t } = useTranslation()
  const { deviceId, workspacePath, threadId, path, mimeType, fileSize, filename } = owner
  const [state, setState] = useState<{ content: string; truncated: boolean } | 'failed' | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void invoke<{ contentBase64: string; size: number; expired?: boolean; truncated?: boolean }>(
      'read_local_attachment_file', { deviceId, workspacePath, threadId, path, mimeType, previewOnly: true }, { signal }
    ).then(result => {
      if (signal.aborted) return
      if (result.expired || (fileSize > 0 && result.size !== fileSize)) {
        setState('failed')
        return
      }
      const bytes = Uint8Array.from(atob(result.contentBase64), character => character.charCodeAt(0))
      const truncated = result.truncated === true
      // Leave an incomplete UTF-8 suffix buffered when the preview ends mid-character.
      setState({ content: new TextDecoder().decode(bytes, { stream: truncated }), truncated })
    }).catch(() => {
      if (!signal.aborted) setState('failed')
    })
    return () => controller.abort()
  }, [deviceId, workspacePath, threadId, path, mimeType, fileSize])

  return (
    <ModalDialog title={filename} testId="message-text-attachment-dialog" onClose={onClose} closeLabel={t('workbench.close')} wide>
      {state === 'failed' ? (
        <p role="alert" className="mt-3 text-sm text-text-secondary">{t('workbench.attachment_text_preview_failed')}</p>
      ) : state ? (
        <>
          <pre className="mt-3 whitespace-pre-wrap break-words font-mono text-sm" data-testid="message-text-attachment-content">
            {state.content}
          </pre>
          {state.truncated && <p className="mt-3 text-sm text-text-secondary">{t('workbench.attachment_text_preview_truncated')}</p>}
        </>
      ) : (
        <p role="status" className="mt-3 text-sm text-text-secondary">{t('workbench.loading')}</p>
      )}
    </ModalDialog>
  )
}

export function MessageTextAttachment({ attachment, onOpenFile }: { attachment: Attachment; onOpenFile?: (path: string) => void }) {
  const preview = getAttachmentTextPreview(attachment) ?? attachment.filename
  const path = attachment.local_path?.trim() || attachment.local_preview_url?.trim()
  const owner = textAttachmentOwner(attachment, path)
  const identity = owner ? JSON.stringify([attachment.id, owner]) : null
  const pageActive = useRetainedPageActive()
  const [openIdentity, setOpenIdentity] = useState<string | null>(null)
  if (openIdentity && (!pageActive || openIdentity !== identity)) setOpenIdentity(null)

  const className = 'inline-flex h-9 max-w-[360px] items-center gap-2 rounded-full border border-border bg-muted px-3 text-left text-sm font-semibold leading-none text-text-primary shadow-sm'
  const body = (
    <>
      <FileText data-testid="message-text-attachment-icon" className="h-3.5 w-3.5 shrink-0 text-text-muted" strokeWidth={1.8} />
      <span data-testid="message-text-attachment-preview" className="min-w-0 truncate">{preview}</span>
    </>
  )
  if (!path) return <div data-testid="message-text-attachment" className={className} aria-label={preview} title={preview}>{body}</div>

  return (
    <>
      <button type="button" data-testid="message-text-attachment" aria-label={preview} title={preview}
        className={`${className} cursor-pointer hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2`}
        onClick={() => {
          if (identity) {
            setOpenIdentity(identity)
            return
          }
          void openLocalFile(path).catch(error => {
            if (onOpenFile) onOpenFile(path)
            else console.error('Failed to open local attachment:', error)
          })
        }}>
        {body}
      </button>
      {owner && pageActive && openIdentity && openIdentity === identity && (
        <TextAttachmentPreview key={identity} owner={owner} onClose={() => setOpenIdentity(null)} />
      )}
    </>
  )
}
