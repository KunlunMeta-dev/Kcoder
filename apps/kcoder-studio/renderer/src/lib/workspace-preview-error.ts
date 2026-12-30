import i18n from '@/i18n'
import { isWorkspaceFileChangedError } from './workspace-file-chunk-revision'

/** Only file I/O errors can confirm absence. A disconnected target has no such evidence. */
export function workspacePreviewError(error: unknown, fallback?: string): string {
  const detail = error instanceof Error ? error.message : ''
  const reason = error && typeof error === 'object' && 'reason' in error ? error.reason : undefined
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  if (reason === 'connection' || /无法连接 KCoder app-server|(?:ECONNREFUSED|ECONNRESET)|app-server (?:disconnected|connection)/i.test(detail))
    return i18n.t('common:workbench.workspace_file_connection_failed')
  if (isWorkspaceFileChangedError(error)) return i18n.t('common:workbench.workspace_file_changed_during_read')
  if (code === 'ENOENT' || code === 'ENOTDIR' ||
    /\b(?:ENOENT|ENOTDIR)\b|\(os error (?:2|3|20)\)$|^No such file or directory\b/i.test(detail))
    return i18n.t('common:workbench.workspace_file_missing')
  if (code === 'EACCES' || code === 'EPERM' ||
    /\b(?:EACCES|EPERM)\b|\(os error (?:5|13)\)$|^(?:Access is denied|Permission denied)\b/i.test(detail))
    return i18n.t('common:workbench.workspace_file_access_denied')
  return fallback || detail || i18n.t('common:workbench.workspace_file_preview_failed')
}
