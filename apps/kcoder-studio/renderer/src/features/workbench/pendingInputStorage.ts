import { getRuntimeConfig } from '@/config/runtime'
import { verifiedAccountContextScopes } from '@/kcoder/accountContextEvents'
import type { Attachment } from '@/types/api'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'

const prefix = () => `kcoder.pending-inputs.v2:${getRuntimeConfig().appBasePath}:`
const legacyPrefix = () => `kcoder.pending-inputs.v1:${getRuntimeConfig().appBasePath}:`
const orderPrefix = () => `kcoder.pending-input-order.v1:${getRuntimeConfig().appBasePath}:`
const draftPrefix = () => `kcoder.composer-drafts.v1:${getRuntimeConfig().appBasePath}:`
const draftAttachmentPrefix = () => `kcoder.composer-draft-attachments.v1:${getRuntimeConfig().appBasePath}:`
const statuses = new Set([
  'queued',
  'failed',
  'sending',
  'accepted',
  'running',
  'unknown',
  'interrupted',
])
export function pendingInputAccountScope(key: string): string | null {
  const accountScopes = verifiedAccountContextScopes()
  const target = [...accountScopes.keys()]
    .sort((a, b) => b.length - a.length)
    .find(id => key.startsWith(`${id}:`))
  return target ? (accountScopes.get(target) ?? null) : null
}

function isPendingInput(row: unknown, key: string): row is RuntimePaneQueuedMessage {
  if (!row || typeof row !== 'object') return false
  const value = row as RuntimePaneQueuedMessage
  return Boolean(
    value.ownerKey === key &&
    typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 1024 &&
    typeof value.content === 'string' && typeof value.createdAt === 'string' &&
    statuses.has(value.status) &&
    (value.turnId === undefined || (typeof value.turnId === 'string' && value.turnId.length > 0)) &&
    (value.subagentClientMessageId === undefined ||
      (typeof value.subagentClientMessageId === 'string' && /^cmd:\d+:.+$/.test(value.subagentClientMessageId) &&
        value.subagentClientMessageId.length <= 128)) &&
    (value.cancelRequested === undefined || typeof value.cancelRequested === 'boolean') &&
    (value.deliveryMode === undefined || value.deliveryMode === 'guidance') &&
    (value.attachments === undefined ||
      (Array.isArray(value.attachments) && value.attachments.every(
        (file: unknown) => file && typeof file === 'object' &&
          'filename' in file && typeof file.filename === 'string' &&
          'id' in file && typeof file.id === 'number'
      )))
  )
}

const inputKey = (key: string, id: string) => `${prefix()}${key}:${encodeURIComponent(id)}`

function savedAttachment(attachment: Attachment): Attachment {
  const saved = { ...attachment }
  delete saved.local_preview_url
  delete saved.text_content
  return saved
}

function savedInput(key: string, row: RuntimePaneQueuedMessage): RuntimePaneQueuedMessage {
  return {
    ...row,
    ownerKey: key,
    attachments: row.attachments?.map(savedAttachment),
  }
}

function readInputOrder(key: string, scope: string): ReadonlyMap<string, number> {
  const positions = new Map<string, number>()
  try {
    const order = JSON.parse(window.localStorage.getItem(orderPrefix() + key) ?? 'null')
    if (order?.scope === scope && Array.isArray(order.ids))
      for (const id of order.ids)
        if (typeof id === 'string' && !positions.has(id)) positions.set(id, positions.size)
  } catch {
    /* Recover the inputs by creation time when their order record is unavailable. */
  }
  return positions
}

/** Profile-local drafts and request identities, never an execution or authorization receipt. */
export function readPendingInputs(key: string): RuntimePaneQueuedMessage[] {
  const rows = new Map<string, RuntimePaneQueuedMessage>()
  const persistedIds = new Set<string>()
  let order: ReadonlyMap<string, number> = new Map()
  try {
    const scope = pendingInputAccountScope(key)
    if (!scope) return []
    order = readInputOrder(key, scope)
    for (const storageKey of Object.keys(window.localStorage)) {
      if (!storageKey.startsWith(`${prefix()}${key}:`)) continue
      try {
        const value = JSON.parse(window.localStorage.getItem(storageKey) ?? 'null')
        if (value?.scope === scope && isPendingInput(value.row, key) &&
          storageKey === inputKey(key, value.row.id)) {
          rows.set(value.row.id, value.row)
          persistedIds.add(value.row.id)
        }
      } catch {
        /* A damaged entry cannot hide other original request identities. */
      }
    }
    for (const storage of [window.localStorage, window.sessionStorage]) {
      const storageKey = legacyPrefix() + key
      try {
        const value = JSON.parse(storage.getItem(storageKey) ?? 'null')
        if (value?.scope !== scope || !Array.isArray(value.rows)) continue
        const legacyRows = value.rows.filter((row: unknown): row is RuntimePaneQueuedMessage => isPendingInput(row, key))
        for (const row of legacyRows) if (!rows.has(row.id)) rows.set(row.id, row)
        let migrated = legacyRows.length === value.rows.length
        for (const row of legacyRows) {
          if (persistedIds.has(row.id)) continue
          const entryKey = inputKey(key, row.id)
          // An existing entry wins; conflicting or damaged bytes are retained for recovery.
          if (window.localStorage.getItem(entryKey) !== null) { migrated = false; continue }
          try {
            window.localStorage.setItem(entryKey, JSON.stringify({ scope, row: savedInput(key, row) }))
            persistedIds.add(row.id)
          } catch {
            migrated = false
          }
        }
        if (migrated) storage.removeItem(storageKey)
      } catch {
        /* Keep the legacy copy until every original input is durably retained. */
      }
    }
  } catch {
    /* Already read identities remain recoverable when storage becomes unavailable. */
  }
  return [...rows.values()]
    .sort((a, b) =>
      (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size) ||
      a.createdAt.localeCompare(b.createdAt)
    )
    .map(row => ({
      ...row,
      // An interrupted page cannot prove what happened to an in-flight input.
      status: row.status === 'queued' || row.status === 'failed' ? row.status : 'unknown',
      notice: undefined,
    }))
}

export function writePendingInputs(
  key: string,
  rows: RuntimePaneQueuedMessage[],
  previousRows?: RuntimePaneQueuedMessage[]
): void {
  try {
    const scope = pendingInputAccountScope(key)
    if (!scope) return
    const previous = previousRows ?? readPendingInputs(key)
    for (const row of rows)
      window.localStorage.setItem(inputKey(key, row.id), JSON.stringify({ scope, row: savedInput(key, row) }))
    const retainedIds = new Set(rows.map(row => row.id))
    // Distinct inputs have distinct keys, so other windows cannot lose an unobserved input.
    for (const row of previous)
      if (!retainedIds.has(row.id)) window.localStorage.removeItem(inputKey(key, row.id))
    const orderKey = orderPrefix() + key
    const observedIds = new Set(previous.map(row => row.id))
    const unobservedOrder = [...readInputOrder(key, scope).keys()]
      .filter(id => !observedIds.has(id) && !retainedIds.has(id) &&
        window.localStorage.getItem(inputKey(key, id)) !== null)
    const ids = [...retainedIds, ...unobservedOrder]
    if (ids.length === 0) window.localStorage.removeItem(orderKey)
    else {
      const order = JSON.stringify({ scope, ids })
      if (window.localStorage.getItem(orderKey) !== order)
        window.localStorage.setItem(orderKey, order)
    }
  } catch {
    console.warn('[KCoder] Pending input recovery storage is unavailable')
  }
}

export function removePendingInputs(keyPrefix: string): void {
  try {
    for (const storage of [window.localStorage, window.sessionStorage])
      for (const key of Object.keys(storage))
        if (key.startsWith(prefix() + keyPrefix) || key.startsWith(legacyPrefix() + keyPrefix) ||
            key.startsWith(orderPrefix() + keyPrefix) || key.startsWith(draftAttachmentPrefix() + keyPrefix))
          storage.removeItem(key)
  } catch {
    /* In-memory cleanup remains available without browser storage. */
  }
}

type ComposerDraftLifetime = 'profile' | 'window'

export interface ComposerDraftAttachmentScope {
  key: string
  accountScope: string
  lifetime: ComposerDraftLifetime
  recover: boolean
}

function composerDraftStorage(lifetime: ComposerDraftLifetime): Storage {
  return lifetime === 'window' ? window.sessionStorage : window.localStorage
}

function composerStorageKey(key: string, lifetime: ComposerDraftLifetime, scope: string): string {
  if (lifetime !== 'window') return key
  // Older windows stored one account per workspace. Only its verified owner
  // can keep using that entry. A different account needs an independent slot.
  const legacy = window.sessionStorage.getItem(key)
  if (legacy !== null) {
    try {
      if (JSON.parse(legacy)?.scope === scope) return key
    } catch {
      // Leave an unidentifiable entry untouched.
    }
  }
  return `${key}:account:${encodeURIComponent(scope)}`
}

export function readComposerDraft(key: string, lifetime: ComposerDraftLifetime = 'profile'): string | null {
  try {
    const scope = pendingInputAccountScope(key)
    if (!scope) return null
    const storageKey = composerStorageKey(draftPrefix() + key, lifetime, scope)
    const value = JSON.parse(composerDraftStorage(lifetime).getItem(storageKey) ?? 'null')
    return value?.scope === scope && typeof value.content === 'string' ? value.content : null
  } catch {
    return null
  }
}

export function writeComposerDraft(key: string, content: string, lifetime: ComposerDraftLifetime = 'profile'): void {
  try {
    const scope = pendingInputAccountScope(key)
    if (!scope) return
    const storageKey = composerStorageKey(draftPrefix() + key, lifetime, scope)
    const storage = composerDraftStorage(lifetime)
    if (content.length === 0) storage.removeItem(storageKey)
    else storage.setItem(storageKey, JSON.stringify({ scope, content }))
  } catch {
    console.warn('[KCoder] Composer draft recovery storage is unavailable')
  }
}

function isReadyDraftAttachment(value: unknown): value is Attachment {
  if (!value || typeof value !== 'object') return false
  const file = value as Attachment
  return file.status === 'ready' && Number.isSafeInteger(file.id) &&
    typeof file.filename === 'string' && typeof file.mime_type === 'string' &&
    typeof file.file_extension === 'string' && typeof file.created_at === 'string' &&
    Number.isSafeInteger(file.file_size) && file.file_size >= 0 &&
    typeof file.local_path === 'string' && file.local_path.length > 0
}

function draftAttachmentReference(file: Attachment): Attachment {
  return {
    id: file.id, filename: file.filename, file_size: file.file_size,
    mime_type: file.mime_type, file_extension: file.file_extension,
    status: 'ready', created_at: file.created_at, local_path: file.local_path,
    image_width: file.image_width, image_height: file.image_height,
    runtime_device_id: file.runtime_device_id, runtime_thread_id: file.runtime_thread_id,
    runtime_workspace_path: file.runtime_workspace_path,
    ui_group_id: file.ui_group_id, ui_group_role: file.ui_group_role, ui_kind: file.ui_kind,
  }
}

export function readComposerDraftAttachments(scope: ComposerDraftAttachmentScope): Attachment[] {
  if (!scope.recover || pendingInputAccountScope(scope.key) !== scope.accountScope) return []
  try {
    const key = composerStorageKey(draftAttachmentPrefix() + scope.key, scope.lifetime, scope.accountScope)
    const stored = JSON.parse(composerDraftStorage(scope.lifetime).getItem(key) ?? 'null')
    if (stored?.scope !== scope.accountScope || !Array.isArray(stored.attachments)) return []
    return stored.attachments.filter(isReadyDraftAttachment).map(draftAttachmentReference)
  } catch {
    return []
  }
}

export function writeComposerDraftAttachments(scope: ComposerDraftAttachmentScope, attachments: Attachment[]): void {
  if (pendingInputAccountScope(scope.key) !== scope.accountScope) return
  try {
    const storage = composerDraftStorage(scope.lifetime)
    const key = composerStorageKey(draftAttachmentPrefix() + scope.key, scope.lifetime, scope.accountScope)
    const ready = attachments.filter(isReadyDraftAttachment).map(draftAttachmentReference)
    if (ready.length === 0) storage.removeItem(key)
    else storage.setItem(key, JSON.stringify({ scope: scope.accountScope, attachments: ready }))
  } catch {
    console.warn('[KCoder] Composer draft attachment recovery storage is unavailable')
  }
}
