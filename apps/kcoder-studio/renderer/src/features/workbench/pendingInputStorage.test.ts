import { afterEach, expect, test, vi } from 'vitest'
import {
  readComposerDraft,
  readComposerDraftAttachments,
  readPendingInputs,
  removePendingInputs,
  writeComposerDraft,
  writeComposerDraftAttachments,
  writePendingInputs,
} from './pendingInputStorage'
import {
  notifyAccountContextChange,
  updateVerifiedAccountContextScope,
} from '@/kcoder/accountContextEvents'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'

const key = 'recovery-target:task'
const row: RuntimePaneQueuedMessage = {
  id: 'original-input',
  content: 'keep this input',
  status: 'sending',
  createdAt: 'now',
}
afterEach(() => removePendingInputs(''))

test('only ready attachments restore from the verified account without transient previews or raw text', () => {
  const scope = { key, accountScope: 'account-a', lifetime: 'profile' as const, recover: true }
  updateVerifiedAccountContextScope('recovery-target', scope.accountScope)
  const image = {
    id: -1, filename: 'owned.png', file_size: 68, mime_type: 'image/png',
    file_extension: 'png', status: 'ready' as const, created_at: 'now',
    local_path: '/owned/attachment.png', local_preview_url: 'blob:discard', text_content: 'discard', text_preview: 'private excerpt',
  }
  writeComposerDraftAttachments(scope, [image, { ...image, id: -2, status: 'uploading' }])
  expect(readComposerDraftAttachments(scope)).toEqual([expect.objectContaining({ id: -1, local_path: image.local_path })])
  expect(readComposerDraftAttachments(scope)[0]).not.toHaveProperty('local_preview_url')
  expect(readComposerDraftAttachments(scope)[0]).not.toHaveProperty('text_content')
  expect(Object.values(localStorage).join(' ')).not.toContain('private excerpt')
  updateVerifiedAccountContextScope('recovery-target', 'account-b')
  expect(readComposerDraftAttachments(scope)).toEqual([])
  expect(readComposerDraftAttachments({ ...scope, accountScope: 'account-b' })).toEqual([])
  updateVerifiedAccountContextScope('recovery-target', scope.accountScope)
  removePendingInputs('recovery-target:')
  expect(readComposerDraftAttachments(scope)).toEqual([])
})

test('reload retains the request identity and changes in-flight work to unknown', () => {
  updateVerifiedAccountContextScope('recovery-target', 'account-a')
  writePendingInputs(key, [row])
  expect(readPendingInputs(key)).toMatchObject([
    { id: row.id, content: row.content, status: 'unknown', ownerKey: key },
  ])
})

test('closing the tab retains queued and unknown inputs in the persistent profile', () => {
  updateVerifiedAccountContextScope('recovery-target', 'account-a')
  writePendingInputs(key, [{ ...row, status: 'queued' }, { ...row, id: 'unconfirmed', status: 'unknown' }])
  sessionStorage.clear()
  expect(readPendingInputs(key)).toMatchObject([
    { id: row.id, content: row.content, status: 'queued' },
    { id: 'unconfirmed', content: row.content, status: 'unknown' },
  ])
})

test('the queue restores its saved order and preserves an unobserved input from another view', () => {
  updateVerifiedAccountContextScope('recovery-target', 'account-a')
  const first: RuntimePaneQueuedMessage = { ...row, status: 'queued', createdAt: '2026-12-04T00:00:00Z' }
  const second = { ...first, id: 'second', createdAt: '2026-12-04T00:01:00Z' }
  const peer = { ...first, id: 'peer', createdAt: '2026-12-04T00:02:00Z' }
  writePendingInputs(key, [first, second])
  writePendingInputs(key, [peer], [])
  writePendingInputs(key, [second, first], [first, second])
  expect(readPendingInputs(key).map(input => input.id)).toEqual([second.id, first.id, peer.id])
})

test('an existing tab migrates its original request identities without overriding persisted work', () => {
  updateVerifiedAccountContextScope('recovery-target', 'account-a')
  const storageKey = 'kcoder.pending-inputs.v1::' + key
  sessionStorage.setItem(storageKey, JSON.stringify({ scope: 'account-a', rows: [{ ...row, ownerKey: key }] }))
  expect(readPendingInputs(key)).toMatchObject([{ id: row.id, status: 'unknown' }])
  expect(sessionStorage.getItem(storageKey)).toBeNull()
  writePendingInputs(key, [{ ...row, content: 'current text', status: 'queued' }])
  sessionStorage.setItem(storageKey, JSON.stringify({ scope: 'account-a', rows: [{ ...row, ownerKey: key }] }))
  expect(readPendingInputs(key)).toMatchObject([{ id: row.id, content: 'current text', status: 'queued' }])
  writePendingInputs(key, [])
  expect(readPendingInputs(key)).toEqual([])
})

test('a partial legacy migration keeps all original inputs and its source until persistence succeeds', () => {
  updateVerifiedAccountContextScope('recovery-target', 'account-a')
  const storageKey = 'kcoder.pending-inputs.v1::' + key
  const legacyRows = [row, { ...row, id: 'second-input' }].map(value => ({ ...value, ownerKey: key }))
  const original = JSON.stringify({ scope: 'account-a', rows: legacyRows })
  sessionStorage.setItem(storageKey, original)
  const setItem = Storage.prototype.setItem
  const failure = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, storageKey, value) {
    if (storageKey.endsWith(':second-input')) throw new Error('fixture quota exceeded')
    setItem.call(this, storageKey, value)
  })
  try {
    expect(readPendingInputs(key).map(input => input.id)).toEqual([row.id, 'second-input'])
    expect(sessionStorage.getItem(storageKey)).toBe(original)
  } finally {
    failure.mockRestore()
  }
  expect(readPendingInputs(key).map(input => input.id)).toEqual([row.id, 'second-input'])
  expect(sessionStorage.getItem(storageKey)).toBeNull()
})

test('interleaved distinct-input writes and deletions cannot overwrite another window', () => {
  updateVerifiedAccountContextScope('recovery-target', 'account-a')
  const first = { ...row, status: 'queued' as const }
  const peer = { ...row, id: 'peer-during-write', status: 'unknown' as const }
  const later = { ...row, id: 'peer-during-delete', status: 'queued' as const }
  const storageKey = 'kcoder.pending-inputs.v2::' + key + ':' + row.id
  const setItem = Storage.prototype.setItem
  let peerWritten = false
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, entryKey, value) {
    if (entryKey === storageKey && !peerWritten) {
      peerWritten = true
      writePendingInputs(key, [peer], [])
    }
    setItem.call(this, entryKey, value)
  })
  try {
    writePendingInputs(key, [first], [])
  } finally {
    write.mockRestore()
  }
  const removeItem = Storage.prototype.removeItem
  const remove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, entryKey) {
    if (entryKey === storageKey) writePendingInputs(key, [later], [])
    removeItem.call(this, entryKey)
  })
  try {
    writePendingInputs(key, [], [first])
  } finally {
    remove.mockRestore()
  }
  expect(readPendingInputs(key).map(input => input.id).sort()).toEqual([later.id, peer.id].sort())
})

test('an unverified or changed account cannot read the previous account draft', () => {
  updateVerifiedAccountContextScope('recovery-target', 'account-a')
  writePendingInputs(key, [row])
  updateVerifiedAccountContextScope('recovery-target', null)
  expect(readPendingInputs(key)).toEqual([])
  updateVerifiedAccountContextScope('recovery-target', 'account-b')
  expect(readPendingInputs(key)).toEqual([])
})

test('target invalidation removes unopened queued drafts without touching other storage', () => {
  sessionStorage.setItem('other-feature', 'keep')
  updateVerifiedAccountContextScope('recovery-target', 'account-a')
  writePendingInputs(key, [row])
  removePendingInputs('recovery-target:')
  expect(readPendingInputs(key)).toEqual([])
  expect(sessionStorage.getItem('other-feature')).toBe('keep')
  sessionStorage.removeItem('other-feature')
})

test('a fresh pane cache restores the queue paused instead of replaying it', async () => {
  vi.resetModules()
  const storage = await import('./pendingInputStorage')
  const account = await import('@/kcoder/accountContextEvents')
  account.updateVerifiedAccountContextScope('fresh-target', 'account')
  storage.writePendingInputs('fresh-target:task', [{ ...row, status: 'queued' }])
  const cache = await import('./runtimeConversationCache')
  expect(cache.getRuntimeConversationQueuedMessagesByKey('fresh-target:task')).toMatchObject([
    { id: row.id, status: 'queued' },
  ])
  expect(cache.getRuntimeConversationQueuePausedByKey('fresh-target:task')).toBe(true)
  cache.evictRuntimeTargetConversations('fresh-target')
  expect(cache.getRuntimeConversationQueuedMessagesByKey('fresh-target:task')).toEqual([])
})

test('account invalidation immediately blocks draft restoration until fresh metadata arrives', () => {
  updateVerifiedAccountContextScope('recovery-target', 'account-a')
  writePendingInputs(key, [row])
  notifyAccountContextChange('recovery-target')
  expect(readPendingInputs(key)).toEqual([])
})

test('same-account reauthentication restores the original input while a different account stays isolated', async () => {
  const cache = await import('./runtimeConversationCache')
  updateVerifiedAccountContextScope('recovery-target', 'account-a')
  writePendingInputs(key, [row])
  notifyAccountContextChange('recovery-target')
  cache.evictRuntimeTargetConversations('recovery-target', true)
  expect(readPendingInputs(key)).toEqual([])
  // A late empty update from the retired pane cannot discard an unverified locator.
  writePendingInputs(key, [])
  updateVerifiedAccountContextScope('recovery-target', 'account-b')
  expect(readPendingInputs(key)).toEqual([])
  updateVerifiedAccountContextScope('recovery-target', 'account-a')
  expect(readPendingInputs(key)).toMatchObject([{ id: row.id, status: 'unknown' }])
})

test('task drafts survive closing the window and blank drafts stay in the current window', () => {
  updateVerifiedAccountContextScope('recovery-target', 'account-a')
  const workspaceKey = 'recovery-target:blank:[7,"/workspace"]'
  writeComposerDraft(key, 'task draft')
  writeComposerDraft(workspaceKey, 'new task draft', 'window')
  expect(readComposerDraft(key)).toBe('task draft')
  expect(readComposerDraft(workspaceKey, 'window')).toBe('new task draft')
  expect(readComposerDraft(workspaceKey)).toBeNull()
  expect(readComposerDraft('recovery-target:other-task')).toBeNull()
  expect(readComposerDraft('recovery-target:blank:[7,"/other-workspace"]', 'window')).toBeNull()
  notifyAccountContextChange('recovery-target')
  expect(readComposerDraft(key)).toBeNull()
  updateVerifiedAccountContextScope('recovery-target', 'account-b')
  expect(readComposerDraft(key)).toBeNull()
  expect(readComposerDraft(workspaceKey, 'window')).toBeNull()
  updateVerifiedAccountContextScope('recovery-target', 'account-a')
  expect(readComposerDraft(key)).toBe('task draft')
  expect(readComposerDraft(workspaceKey, 'window')).toBe('new task draft')
  sessionStorage.clear()
  expect(readComposerDraft(workspaceKey, 'window')).toBeNull()
  expect(readComposerDraft(key)).toBe('task draft')
  writeComposerDraft(key, '')
  expect(readComposerDraft(key)).toBeNull()
})

test('edits and explicit clears in a different account leave the original blank draft and attachments intact', () => {
  const blank = 'recovery-target:blank:[7,"/workspace"]'
  const first = { key: blank, accountScope: 'account-a', lifetime: 'window' as const, recover: true }
  const other = { ...first, accountScope: 'account-b' }
  const file = { id: -1, filename: 'first.png', file_size: 68, mime_type: 'image/png',
    file_extension: 'png', status: 'ready' as const, created_at: 'now', local_path: '/owned/first.png' }
  updateVerifiedAccountContextScope('recovery-target', first.accountScope)
  writeComposerDraft(blank, 'first draft', 'window')
  writeComposerDraftAttachments(first, [file])
  updateVerifiedAccountContextScope('recovery-target', other.accountScope)
  expect(readComposerDraft(blank, 'window')).toBeNull()
  expect(readComposerDraftAttachments(other)).toEqual([])
  writeComposerDraft(blank, 'second draft', 'window')
  writeComposerDraftAttachments(other, [])
  updateVerifiedAccountContextScope('recovery-target', first.accountScope)
  expect(readComposerDraft(blank, 'window')).toBe('first draft')
  expect(readComposerDraftAttachments(first)).toMatchObject([file])
  writeComposerDraft(blank, '', 'window')
  updateVerifiedAccountContextScope('recovery-target', other.accountScope)
  expect(readComposerDraft(blank, 'window')).toBe('second draft')
  writeComposerDraft(blank, '', 'window')
})

test('a legacy window draft stays with its original verified account', () => {
  const blank = 'recovery-target:blank:[null,null]'
  sessionStorage.setItem(`kcoder.composer-drafts.v1::${blank}`, JSON.stringify({ scope: 'a', content: 'old draft' }))
  updateVerifiedAccountContextScope('recovery-target', 'b')
  expect(readComposerDraft(blank, 'window')).toBeNull()
  writeComposerDraft(blank, 'new draft', 'window')
  updateVerifiedAccountContextScope('recovery-target', 'a')
  expect(readComposerDraft(blank, 'window')).toBe('old draft')
  writeComposerDraft(blank, '', 'window')
  updateVerifiedAccountContextScope('recovery-target', 'b')
  expect(readComposerDraft(blank, 'window')).toBe('new draft')
  writeComposerDraft(blank, '', 'window')
})

test('separate application mounts cannot restore each other\'s input or composer draft', () => {
  updateVerifiedAccountContextScope('recovery-target', 'account-a')
  try {
    window.__KCODER_STUDIO_RUNTIME_CONFIG__ = { appBasePath: '/first' }
    writePendingInputs(key, [row])
    writeComposerDraft(key, 'private mounted draft')
    window.__KCODER_STUDIO_RUNTIME_CONFIG__ = { appBasePath: '/second' }
    expect(readPendingInputs(key)).toEqual([])
    expect(readComposerDraft(key)).toBeNull()
    window.__KCODER_STUDIO_RUNTIME_CONFIG__ = { appBasePath: '/first' }
    expect(readPendingInputs(key)).toMatchObject([{ id: row.id }])
    expect(readComposerDraft(key)).toBe('private mounted draft')
  } finally {
    removePendingInputs('')
    writeComposerDraft(key, '')
    delete window.__KCODER_STUDIO_RUNTIME_CONFIG__
  }
})
