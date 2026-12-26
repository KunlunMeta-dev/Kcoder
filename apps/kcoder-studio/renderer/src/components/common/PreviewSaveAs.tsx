import { FileDown, Loader2 } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { desktopHost } from '@/kcoder/desktopHost'
import { downloadLink } from '@/kcoder/downloadLink'

type Content = string | Blob | ((current: () => boolean) => Promise<Blob>)

interface SavePicker {
  showSaveFilePicker?: (options: { suggestedName: string }) => Promise<{
    createWritable(): Promise<FileSystemWritableFileStream>
  }>
}

function suggestedName(name: string) {
  const leaf = name.split(/[\\/]/).at(-1) ?? ''
  const safe = Array.from(leaf, c =>
    c.charCodeAt(0) < 32 || /[<>:"|?*\u007f\u202a-\u202e\u2066-\u2069]/.test(c) ? '_' : c
  )
    .join('')
    .trim()
    .replace(/[. ]+$/, '')
  if (!safe) return 'file'
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(safe) ? '_' + safe : safe
}

async function saveCopy(name: string, content: Content, current: () => boolean) {
  const filename = suggestedName(name)
  // Ask for the destination while the user gesture is still active. Desktop
  // downloads use the host's main-frame permit and its native Save As dialog.
  const picker = !desktopHost()?.download && (window as SavePicker).showSaveFilePicker
  const handle = picker ? await picker.call(window, { suggestedName: filename }) : null
  if (!current()) return
  const blob =
    typeof content === 'function'
      ? await content(current)
      : typeof content === 'string'
        ? new Blob([content], { type: 'text/plain;charset=utf-8' })
        : content
  if (!current()) return
  if (handle) {
    const writer = await handle.createWritable()
    try {
      if (!current()) return await writer.abort()
      await writer.write(blob)
      if (!current()) return await writer.abort()
      await writer.close()
    } catch (error) {
      await writer.abort().catch(() => {})
      throw error
    }
    return
  }
  const link = document.createElement('a')
  const url = URL.createObjectURL(blob)
  link.download = filename
  link.href = url
  link.hidden = true
  document.body.append(link)
  try {
    await downloadLink(link)
  } finally {
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

export function PreviewSaveAs({
  name,
  content,
  compact,
  disabled,
}: {
  name: string
  content: Content | null
  compact?: boolean
  disabled?: boolean
}) {
  const { t } = useTranslation('common')
  const [busy, setBusy] = useState(false)
  const owner = useRef<symbol | null>(null)
  useLayoutEffect(
    () => () => {
      owner.current = null
    },
    []
  )
  const save = async () => {
    if (owner.current || disabled || content === null) return
    const token = Symbol()
    owner.current = token
    setBusy(true)
    const current = () => owner.current === token
    try {
      await saveCopy(name, content, current)
    } catch (error) {
      if (current() && !(error instanceof DOMException && error.name === 'AbortError')) {
        window.dispatchEvent(
          new CustomEvent('kcoder:download-result', {
            detail: { status: 'interrupted', filename: name },
          })
        )
      }
    } finally {
      if (current()) {
        owner.current = null
        setBusy(false)
      }
    }
  }
  const label = t('workbench.workspace_file_save_as')
  const reason = content === null ? t('workbench.workspace_file_save_as_incomplete') : label
  return (
    <button
      type="button"
      data-testid="preview-save-as"
      aria-label={label}
      title={reason}
      aria-busy={busy}
      disabled={disabled || busy || content === null}
      onClick={() => void save()}
      className="inline-flex h-8 min-w-8 shrink-0 items-center justify-center gap-1.5 rounded-md px-2 text-sm text-text-secondary hover:bg-muted hover:text-text-primary disabled:opacity-50 max-md:min-h-11 max-md:min-w-11"
    >
      {busy ? (
        <Loader2 aria-hidden className="size-4 animate-spin" />
      ) : (
        <FileDown aria-hidden className="size-4" />
      )}
      {compact ? (
        <span className="hidden [@container(min-width:42rem)]:inline">{label}</span>
      ) : (
        label
      )}
    </button>
  )
}
