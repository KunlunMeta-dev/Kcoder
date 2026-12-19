import { useRef } from 'react'
import { Plus, Paperclip, Users, X } from 'lucide-react'
import { ActionMenu } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import type { GroupAttachments } from './useGroupAttachments'

/** The add-file button for a composer's action row. */
export function GroupAttachmentButton({
  attachments,
  disabled,
  meeting,
}: {
  attachments: GroupAttachments
  disabled: boolean
  meeting?: { label: string; disabled: boolean; start: () => void }
}) {
  const { t } = useTranslation('groupChat')
  const picker = useRef<HTMLInputElement>(null)
  return (
    <>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        data-testid="group-chat-attachment-input"
        onChange={event => {
          attachments.add(Array.from(event.target.files ?? []))
          event.target.value = ''
        }}
      />
      <ActionMenu ariaLabel={t(meeting ? 'casual.addMenu' : 'attachmentTray.add')} testId="group-composer-add" icon={Plus} placement="top-start"
        triggerClassName="group-composer-upload" disabled={disabled}
        items={[
          { testId: 'group-composer-upload-file', label: t('attachmentTray.add'), icon: Paperclip, disabled: !attachments.available, onSelect: () => picker.current?.click() },
          ...(meeting ? [{ testId: 'group-composer-start-meeting', label: meeting.label, icon: Users, disabled: meeting.disabled, onSelect: meeting.start }] : []),
        ]} />
    </>
  )
}

/** Files waiting to be sent with a composer, each with its state and a remove action. */
export function GroupAttachmentList({
  attachments,
  disabled,
}: {
  attachments: GroupAttachments
  disabled: boolean
}) {
  const { t } = useTranslation('groupChat')
  if (!attachments.items.length && !attachments.dragging) return null
  return (
    <div className="space-y-1">
      {attachments.dragging && (
        <p className="text-sm text-text-secondary">{t('attachmentTray.drop')}</p>
      )}
      {attachments.items.length > 0 && (
        <ul
          aria-label={t('attachmentTray.list')}
          data-testid="group-chat-attachments"
          className="flex flex-wrap gap-2"
        >
          {attachments.items.map(item => (
            <li
              key={item.key}
              className="flex max-w-[min(15rem,100%)] items-center gap-1 rounded-lg bg-background px-2 py-1 text-sm"
            >
              <span className="min-w-0 truncate" title={item.name}>{item.name}</span>
              <span
                className={
                  item.status === 'failed'
                    ? 'shrink-0 text-destructive'
                    : 'shrink-0 text-text-secondary'
                }
              >
                {item.status === 'uploading'
                  ? t('attachmentTray.uploading', {
                      percent: item.total ? Math.floor((item.sent / item.total) * 100) : 0,
                    })
                  : item.status === 'failed'
                    ? t(`attachmentTray.failure.${item.failure ?? 'failed'}`)
                    : null}
              </span>
              <button
                type="button"
                disabled={disabled}
                className="shrink-0 rounded p-0.5 text-text-secondary hover:text-text-primary"
                aria-label={t('attachmentTray.remove', { name: item.name })}
                onClick={() => attachments.remove(item.key)}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
