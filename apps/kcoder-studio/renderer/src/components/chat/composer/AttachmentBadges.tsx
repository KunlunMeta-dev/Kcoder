import { imageSizeIssue } from '@/lib/imageValidation'
import { ChevronRight, FileText, Loader2, MessageSquare, X } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import type { Attachment, AttachmentUploadError, AttachmentUploadProgress } from '@/types/api'
import type { CodeCommentContext } from '@/types/workspace-files'
import {
  getAttachmentTextPreview,
  getAttachmentTypeLabel,
  isImageAttachment,
  isTextAttachment,
} from '@/lib/attachments'
import { AttachmentImagePreview } from '../AttachmentImagePreview'

interface AttachmentBadgesProps {
  attachments: Attachment[]
  uploadingFiles: Map<string, AttachmentUploadProgress>
  errors: Map<string, AttachmentUploadError>
  codeComments?: CodeCommentContext[]
  onRemoveAttachment: (attachmentId: number) => void
  onCancelUpload?: (fileId: string) => void
  onShowTextAttachment?: (attachment: Attachment) => void
  onClearCodeComments?: () => void
}

function RemoveAttachmentButton({
  attachmentId,
  onRemoveAttachment,
}: {
  attachmentId: number
  onRemoveAttachment: (attachmentId: number) => void
}) {
  return (
    <button
      type="button"
      data-testid="remove-attachment-button"
      onClick={() => onRemoveAttachment(attachmentId)}
      className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-text-primary text-white shadow-sm transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
      aria-label="Remove attachment"
    >
      <X className="h-3 w-3" />
    </button>
  )
}

function DocumentAttachmentCard({
  attachment,
  onRemoveAttachment,
}: {
  attachment: Attachment
  onRemoveAttachment: (attachmentId: number) => void
}) {
  const typeLabel = getAttachmentTypeLabel(attachment)

  return (
    <div
      data-testid="attachment-badge"
      className="relative inline-flex h-14 w-[220px] items-center gap-3 rounded-xl border border-border bg-background px-3 pr-8 text-xs text-text-secondary shadow-sm"
    >
      <span
        data-testid="attachment-document-icon"
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-red-50 text-xs font-semibold leading-none text-red-600"
      >
        {typeLabel}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium text-text-primary">{attachment.filename}</span>
        <span className="truncate text-text-secondary">{typeLabel}</span>
      </span>
      <RemoveAttachmentButton
        attachmentId={attachment.id}
        onRemoveAttachment={onRemoveAttachment}
      />
    </div>
  )
}

function TextAttachmentCard({
  attachment,
  onRemoveAttachment,
  onShowTextAttachment,
}: {
  attachment: Attachment
  onRemoveAttachment: (attachmentId: number) => void
  onShowTextAttachment?: (attachment: Attachment) => void
}) {
  const { t } = useTranslation('common')
  const preview = getAttachmentTextPreview(attachment) ?? attachment.filename
  const canShowInTextbox = Boolean(attachment.text_content && onShowTextAttachment)

  return (
    <div
      data-testid="attachment-badge"
      className="relative inline-flex h-[72px] max-w-full items-center gap-3 rounded-[20px] border border-border bg-muted px-3 pr-8 text-left shadow-sm sm:max-w-[420px]"
    >
      <span
        data-testid="attachment-text-icon"
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-text-primary text-background"
      >
        <FileText className="h-5 w-5" strokeWidth={1.8} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span
          data-testid="attachment-text-preview"
          className="truncate text-sm font-semibold leading-5 text-text-primary"
          title={preview}
        >
          {preview}
        </span>
        {canShowInTextbox ? (
          <button
            type="button"
            data-testid="show-text-attachment-button"
            className="inline-flex w-fit max-w-full items-center gap-1 truncate text-sm leading-5 text-text-secondary hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
            onClick={() => onShowTextAttachment?.(attachment)}
          >
            <span className="truncate">{t('workbench.show_text_attachment_in_composer')}</span>
            <ChevronRight className="h-3.5 w-3.5 shrink-0" />
          </button>
        ) : (
          <span className="truncate text-sm leading-5 text-text-secondary">
            {getAttachmentTypeLabel(attachment)}
          </span>
        )}
      </span>
      <RemoveAttachmentButton
        attachmentId={attachment.id}
        onRemoveAttachment={onRemoveAttachment}
      />
    </div>
  )
}

function CodeCommentBadge({ count, onRemove }: { count: number; onRemove?: () => void }) {
  const { t } = useTranslation('common')

  return (
    <div
      data-testid="code-comment-context-badge"
      className="relative inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 pr-7 text-xs font-medium text-text-primary shadow-sm"
    >
      <MessageSquare className="h-3.5 w-3.5 text-text-secondary" />
      <span>{t('workbench.code_comment_count', { count })}</span>
      {onRemove && (
        <button
          type="button"
          data-testid="remove-code-comment-context-button"
          onClick={onRemove}
          className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full bg-text-primary text-white shadow-sm transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
          aria-label={t('workbench.remove_code_comments')}
        >
          <X className="h-2.5 w-2.5" />
        </button>
      )}
    </div>
  )
}

export function AttachmentBadges({
  attachments,
  uploadingFiles,
  errors,
  codeComments = [],
  onRemoveAttachment,
  onCancelUpload,
  onShowTextAttachment,
  onClearCodeComments,
}: AttachmentBadgesProps) {
  const { t } = useTranslation('common')
  const codeCommentCount = codeComments?.length ?? 0
  const visibleAttachments = attachments.filter(
    attachment => attachment.ui_group_role !== 'companion'
  )
  if (
    attachments.length === 0 &&
    uploadingFiles.size === 0 &&
    errors.size === 0 &&
    codeCommentCount === 0
  ) {
    return null
  }

  return (
    <div className="mb-3 flex flex-wrap gap-2" data-testid="attachment-badge-list">
      {visibleAttachments.map(attachment =>
        attachment.image_width &&
        attachment.image_height &&
        imageSizeIssue(attachment.image_width, attachment.image_height) === 'small' ? (
          <p
            key={`size-${attachment.id}`}
            role="status"
            className="w-full text-xs text-text-secondary"
          >
            {t('imageFeedback.small', {
              width: attachment.image_width,
              height: attachment.image_height,
              min: 32,
            })}
          </p>
        ) : null
      )}
      {codeCommentCount > 0 && (
        <CodeCommentBadge count={codeCommentCount} onRemove={onClearCodeComments} />
      )}
      {visibleAttachments.map(attachment =>
        isImageAttachment(attachment) ? (
          <div
            key={attachment.id}
            data-testid="attachment-badge"
            className="relative h-20 w-20 shrink-0"
          >
            <AttachmentImagePreview
              attachment={attachment}
              buttonTestId="attachment-image-preview-button"
              imageTestId="attachment-image-preview"
              loadingTestId="attachment-image-preview-loading"
              errorTestId="attachment-image-preview-error"
              imageClassName="h-full w-full rounded-xl object-cover"
              placeholderClassName="flex h-full w-full items-center justify-center rounded-xl border border-border bg-surface text-text-muted"
              buttonClassName="block h-full w-full cursor-zoom-in p-0 text-left"
            />
            {attachment.ui_kind === 'appshot' && (
              <span
                data-testid="attachment-appshot-label"
                className="pointer-events-none absolute bottom-1 left-1 rounded-md bg-black/70 px-1.5 py-0.5 text-xs font-medium text-white"
              >
                {t('workbench.appshot_attachment_label', '应用快照')}
              </span>
            )}
            <RemoveAttachmentButton
              attachmentId={attachment.id}
              onRemoveAttachment={onRemoveAttachment}
            />
          </div>
        ) : isTextAttachment(attachment) ? (
          <TextAttachmentCard
            key={attachment.id}
            attachment={attachment}
            onRemoveAttachment={onRemoveAttachment}
            onShowTextAttachment={onShowTextAttachment}
          />
        ) : (
          <DocumentAttachmentCard
            key={attachment.id}
            attachment={attachment}
            onRemoveAttachment={onRemoveAttachment}
          />
        )
      )}
      {Array.from(uploadingFiles.entries()).map(([fileId, upload]) => (
        <div
          key={fileId}
          data-testid="uploading-attachment-badge"
          className="relative inline-flex h-20 w-20 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-border bg-surface text-text-secondary shadow-sm"
          aria-label={t('attachment_uploading', {
            name: upload.file.name,
            progress: upload.progress,
          })}
          title={t('attachment_uploading', { name: upload.file.name, progress: upload.progress })}
        >
          {upload.previewUrl ? (
            <img
              data-testid="uploading-attachment-image-preview"
              src={upload.previewUrl}
              alt=""
              decoding="async"
              className="h-full w-full object-cover"
            />
          ) : (
            <FileText className="h-8 w-8 text-text-muted/70" />
          )}
          <span className="absolute inset-0 flex flex-col items-center justify-center gap-0.5 bg-black/25 text-white">
            <Loader2 className="h-6 w-6 animate-spin" aria-hidden="true" />
            <span className="text-xs font-semibold leading-3">{upload.progress}%</span>
          </span>
          <span className="absolute inset-x-1 bottom-1 truncate rounded bg-black/55 px-1 text-center text-xs leading-4 text-white">
            {upload.file.name}
          </span>
          <button
            type="button"
            data-testid="cancel-upload-button"
            onClick={() => (onCancelUpload ? onCancelUpload(fileId) : upload.cancel?.())}
            className="absolute -right-0.5 -top-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-text-primary text-white shadow-sm transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
            aria-label={t('attachment_cancel_upload', { name: upload.file.name })}
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ))}
      {Array.from(errors.entries()).map(([fileId, error]) => (
        <div
          key={fileId}
          data-testid="attachment-error-badge"
          title={`${error.filename}: ${error.message}`}
          className="inline-flex max-w-[260px] items-center gap-2 rounded-full border border-red-200 bg-red-50 px-3 py-1.5 text-xs text-red-700"
        >
          <FileText className="h-4 w-4 shrink-0" />
          <span
            role="alert"
            data-testid="attachment-error-message"
            className="inline-flex min-w-0 items-center gap-2"
          >
            <span className="min-w-0 truncate">{error.filename}</span>
            <span className="min-w-0 truncate">{error.message}</span>
          </span>
          {onCancelUpload && (
            <button
              type="button"
              data-testid="dismiss-attachment-error"
              aria-label={t('attachment_dismiss_error', { name: error.filename })}
              className="flex size-6 shrink-0 items-center justify-center rounded-full hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus max-md:min-h-11 max-md:min-w-11"
              onClick={() => onCancelUpload(fileId)}
            >
              <X className="size-3" />
            </button>
          )}
        </div>
      ))}
    </div>
  )
}
