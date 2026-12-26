import i18n from '@/i18n'

/** Only show the bounded file names reported by rollback preflight. */
export function workspaceRewindError(error: unknown): string | undefined {
  if (!(error instanceof Error)) return
  const message = error.message
  const blocked = message.match(/partial workspace rewind blocked: (.+)$/)
  if (blocked) return i18n.t('workbench.rewind_partial_files', { files: blocked[1] })
  const changed = message.match(/workspace file changed since the last tracked edit: (.+)$/)
  if (changed) return i18n.t('workbench.rewind_changed_file', { file: changed[1] })
  const unavailable = message.match(/workspace rewind target unavailable: (.+)$/)
  if (unavailable) return i18n.t('workbench.rewind_path_problem', { file: unavailable[1] })
}
