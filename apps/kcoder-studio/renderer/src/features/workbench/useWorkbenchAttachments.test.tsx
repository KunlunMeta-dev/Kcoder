import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { useWorkbenchAttachments } from './useWorkbenchAttachments'
import type { Attachment } from '@/types/api'
import * as imageValidation from '@/lib/imageValidation'
import { attachmentImageFile } from '@/lib/attachments'
import { updateVerifiedAccountContextScope } from '@/kcoder/accountContextEvents'
import { readComposerDraftAttachments, removePendingInputs, writeComposerDraftAttachments } from './pendingInputStorage'

afterEach(() => vi.restoreAllMocks())

const restoredImage: Attachment = {
  id: -13, filename: 'owned.png', file_size: 68, mime_type: 'image/png',
  file_extension: 'png', status: 'ready', created_at: 'now',
  local_path: '/owned/draft-attachments/content/owned.png', runtime_device_id: 'attachment-scope-test',
}

test('the attachment selection cannot cross account, session or new-task boundaries', () => {
  const targetId = 'attachment-scope-test'
  const first = { key: `${targetId}:first`, accountScope: 'account-a', lifetime: 'profile' as const, recover: true }
  const other = { ...first, key: `${targetId}:other` }
  const blank = { ...first, key: `${targetId}:blank:project`, lifetime: 'window' as const }
  const { result, rerender } = renderHook(
    ({ scopeKey, draftScope }) => useWorkbenchAttachments({ scopeKey, draftScope }),
    { initialProps: { scopeKey: 'runtime:first', draftScope: first } },
  )
  try {
    updateVerifiedAccountContextScope(targetId, 'account-a')
    act(() => result.current.addExistingAttachment(restoredImage))
    rerender({ scopeKey: 'runtime:other', draftScope: other })
    expect(result.current.attachments).toEqual([])
    rerender({ scopeKey: 'runtime:first', draftScope: first })
    expect(result.current.attachments).toEqual([restoredImage])
    updateVerifiedAccountContextScope(targetId, 'account-b')
    rerender({ scopeKey: 'runtime:first', draftScope: { ...first, accountScope: 'account-b' } })
    expect(result.current.attachments).toEqual([])
    rerender({ scopeKey: 'blank:0', draftScope: { ...blank, accountScope: 'account-b' } })
    act(() => result.current.addExistingAttachment(restoredImage))
    rerender({ scopeKey: 'blank:1', draftScope: { ...blank, accountScope: 'account-b', recover: false } })
    expect(result.current.attachments).toEqual([])
  } finally {
    removePendingInputs(`${targetId}:`)
    updateVerifiedAccountContextScope(targetId, null)
  }
})

test('a late send acknowledgement cannot clear a newer blank attachment in the same workspace', () => {
  const targetId = 'attachment-scope-test'
  const scope = { key: `${targetId}:blank:project`, accountScope: 'account-a', lifetime: 'window' as const, recover: true }
  updateVerifiedAccountContextScope(targetId, scope.accountScope)
  const { result, rerender, unmount } = renderHook(
    (scopeKey: string) => useWorkbenchAttachments({ scopeKey, draftScope: { ...scope, recover: false } }),
    { initialProps: 'blank:1' }
  )
  try {
    act(() => result.current.addExistingAttachment(restoredImage))
    const completeFirst = result.current.resetAttachments
    rerender('blank:2')
    expect(readComposerDraftAttachments(scope)).toEqual([])
    const next = { ...restoredImage, id: -14, filename: 'second.png' }
    act(() => result.current.addExistingAttachment(next))
    act(() => completeFirst([restoredImage.id]))
    expect(result.current.attachments).toEqual([next])
    expect(readComposerDraftAttachments(scope)).toMatchObject([next])
  } finally {
    unmount()
    removePendingInputs(`${targetId}:`)
    updateVerifiedAccountContextScope(targetId, null)
  }
})

test('only unbound uploads follow the same hosted draft and release their preview in its new context', () => {
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const shared = { id: 7, status: 'ready', filename: 'cloud.png', local_preview_url: 'blob:hosted' } as Attachment
  const { result, rerender } = renderHook(
    ({ memoryTargetKey, hostedDraftOwner }) => useWorkbenchAttachments({ memoryTargetKey, hostedDraftOwner }),
    { initialProps: { memoryTargetKey: 'one', hostedDraftOwner: 'user-a:blank:1' } },
  )
  act(() => {
    result.current.addExistingAttachment(shared)
    result.current.addExistingAttachment({ ...shared, id: 8, local_preview_url: undefined, runtime_device_id: 'device' })
    result.current.addExistingAttachment(restoredImage)
  })
  rerender({ memoryTargetKey: 'two', hostedDraftOwner: 'user-a:blank:1' })
  expect(result.current.attachments).toEqual([shared])
  expect(revoke).not.toHaveBeenCalled()
  rerender({ memoryTargetKey: 'three', hostedDraftOwner: 'user-b:blank:1' })
  expect(result.current.attachments).toEqual([])
  rerender({ memoryTargetKey: 'two', hostedDraftOwner: 'user-a:blank:1' })
  act(() => result.current.resetAttachments())
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:hosted')
  rerender({ memoryTargetKey: 'one', hostedDraftOwner: 'user-a:blank:1' })
  expect(result.current.attachments.map(file => file.id)).toEqual([8, -13])
})

test('restoration checks two references at a time and an unavailable original can be dismissed', async () => {
  const targetId = 'attachment-scope-test'
  const scope = { key: `${targetId}:recover`, accountScope: 'account', lifetime: 'profile' as const, recover: true }
  updateVerifiedAccountContextScope(targetId, scope.accountScope)
  writeComposerDraftAttachments(scope, [restoredImage, { ...restoredImage, id: -14 }, { ...restoredImage, id: -15 }])
  const checks: { signal: AbortSignal; resolve: (result: 'available' | 'expired' | 'changed') => void; reject: (error: Error) => void }[] = []
  const verifyRecoveredAttachment = vi.fn((_file: Attachment, signal: AbortSignal) =>
    new Promise<'available' | 'expired' | 'changed'>((resolve, reject) => checks.push({ signal, resolve, reject })))
  const { result, rerender } = renderHook(({ draftScope }) => useWorkbenchAttachments({ draftScope, verifyRecoveredAttachment }),
    { initialProps: { draftScope: scope } })
  try {
    expect(verifyRecoveredAttachment).toHaveBeenCalledTimes(2)
    expect(result.current.attachments).toEqual([])
    expect(result.current.isAttachmentReadyToSend).toBe(false)
    await act(async () => checks[0].reject(new Error('connection interrupted')))
    expect(verifyRecoveredAttachment).toHaveBeenCalledTimes(3)
    await act(async () => {
      checks[1].resolve('expired')
      checks[2].resolve('available')
    })
    expect(result.current.attachments.map(file => file.id)).toEqual([-15])
    expect(result.current.errors.size).toBe(2)
    expect(result.current.isAttachmentReadyToSend).toBe(false)
    act(() => { for (const key of result.current.errors.keys()) result.current.cancelUpload(key) })
    expect(result.current.isAttachmentReadyToSend).toBe(true)
    expect([...result.current.state.recovery.keys()].map(file => file.id)).toEqual([-15])
    rerender({ draftScope: { ...scope, key: `${targetId}:unrelated` } })
    expect(result.current.attachments).toEqual([])
  } finally {
    removePendingInputs(`${targetId}:`)
    updateVerifiedAccountContextScope(targetId, null)
  }
})

test.each(['remove', 'reset'] as const)('%s stops recovery without reading the discarded file again', async action => {
  const targetId = 'attachment-scope-test'
  const draftScope = { key: `${targetId}:discard`, accountScope: 'account', lifetime: 'profile' as const, recover: true }
  updateVerifiedAccountContextScope(targetId, draftScope.accountScope)
  writeComposerDraftAttachments(draftScope, [restoredImage])
  const checks: { signal: AbortSignal; finish: (status: 'available') => void }[] = []
  const verifyRecoveredAttachment = vi.fn((_file: Attachment, signal: AbortSignal) =>
    new Promise<'available'>(finish => checks.push({ signal, finish })))
  const { result } = renderHook(() => useWorkbenchAttachments({ draftScope, verifyRecoveredAttachment }))
  try {
    expect(result.current.isUploading).toBe(true)
    await act(async () => {
      if (action === 'remove') await result.current.removeAttachment(restoredImage.id)
      else result.current.resetAttachments([restoredImage.id])
    })
    await act(async () => checks[0].finish('available'))
    expect(verifyRecoveredAttachment).toHaveBeenCalledTimes(1)
    expect(checks[0].signal.aborted).toBe(true)
    expect(result.current.state.recovery.size).toBe(0)
    expect(result.current.isUploading).toBe(false)
    expect(result.current.attachments).toEqual([])
  } finally {
    removePendingInputs(`${targetId}:`)
    updateVerifiedAccountContextScope(targetId, null)
  }
})

test('discarding one pending file keeps its sibling check and releases its slot', async () => {
  const targetId = 'attachment-scope-test'
  const draftScope = { key: `${targetId}:siblings`, accountScope: 'account', lifetime: 'profile' as const, recover: true }
  updateVerifiedAccountContextScope(targetId, draftScope.accountScope)
  writeComposerDraftAttachments(draftScope, [restoredImage, { ...restoredImage, id: -14 }, { ...restoredImage, id: -15 }])
  const checks: { id: number; signal: AbortSignal; finish: (status: 'available') => void }[] = []
  const verifyRecoveredAttachment = vi.fn((file: Attachment, signal: AbortSignal) =>
    new Promise<'available'>(finish => checks.push({ id: file.id, signal, finish })))
  const { result } = renderHook(() => useWorkbenchAttachments({ draftScope, verifyRecoveredAttachment }))
  try {
    expect(checks.map(check => check.id)).toEqual([-13, -14])
    await act(async () => result.current.removeAttachment(-13))
    expect(checks[0].signal.aborted).toBe(true)
    expect(checks[1].signal.aborted).toBe(false)
    expect(checks.map(check => check.id)).toEqual([-13, -14, -15])
    await act(async () => checks[2].finish('available'))
    expect(result.current.attachments.map(file => file.id)).toEqual([-15])
    expect(result.current.isAttachmentReadyToSend).toBe(false)
    await act(async () => checks[1].finish('available'))
    expect(result.current.attachments.map(file => file.id)).toEqual([-14, -15])
    expect(result.current.isAttachmentReadyToSend).toBe(true)
  } finally {
    removePendingInputs(`${targetId}:`)
    updateVerifiedAccountContextScope(targetId, null)
  }
})

test('a late attachment check cannot update a different account selection', async () => {
  const targetId = 'attachment-scope-test'
  const first = { key: `${targetId}:late`, accountScope: 'account-a', lifetime: 'profile' as const, recover: true }
  updateVerifiedAccountContextScope(targetId, first.accountScope)
  writeComposerDraftAttachments(first, [restoredImage])
  let retired!: AbortSignal
  let finish!: (status: 'available') => void
  const verifyRecoveredAttachment = vi.fn((_file: Attachment, signal: AbortSignal) => {
    retired = signal
    return new Promise<'available'>(resolve => { finish = resolve })
  })
  const { result, rerender } = renderHook(
    ({ draftScope }) => useWorkbenchAttachments({ draftScope, verifyRecoveredAttachment }),
    { initialProps: { draftScope: first } },
  )
  try {
    updateVerifiedAccountContextScope(targetId, 'account-b')
    rerender({ draftScope: { ...first, accountScope: 'account-b' } })
    expect(retired.aborted).toBe(true)
    const current = { ...restoredImage, id: -20, filename: 'current.png' }
    act(() => result.current.addExistingAttachment(current))
    await act(async () => finish('available'))
    expect(result.current.attachments).toEqual([current])
  } finally {
    removePendingInputs(`${targetId}:`)
    updateVerifiedAccountContextScope(targetId, null)
  }
})

test.each([['image.png', 'image.png'], ['first.png', 'second.png']])('images %s and %s stay independent and preserve selection order when uploads finish backwards', async (first, second) => {
  vi.spyOn(imageValidation, 'inspectImageFile')
    .mockResolvedValueOnce({ image_width: 100, image_height: 100, previewUrl: 'blob:first' })
    .mockResolvedValueOnce({ image_width: 100, image_height: 100, previewUrl: 'blob:second' })
  const pending: { signal?: AbortSignal; resolve: (attachment: Attachment) => void }[] = []
  const upload = vi.fn((_file, _progress, signal) => new Promise<Attachment>(resolve => pending.push({ signal, resolve })))
  const { result } = renderHook(() => useWorkbenchAttachments({ uploadAttachment: upload }))
  let selected!: Promise<void>
  act(() => {
    selected = result.current.handleFileSelect([
      new File(['first'], first, { type: 'image/png' }),
      new File(['second'], second, { type: 'image/png' }),
    ])
  })
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(2))
  expect(pending.every(upload => !upload.signal?.aborted)).toBe(true)
  expect(result.current.uploadingFiles.size).toBe(2)
  await act(async () => pending[1].resolve({ id: -2, filename: 'image.png', status: 'ready' } as Attachment))
  expect(result.current.isAttachmentReadyToSend).toBe(false)
  await act(async () => {
    pending[0].resolve({ id: -1, filename: 'image.png', status: 'ready' } as Attachment)
    await selected
  })
  expect(result.current.attachments.map(attachment => attachment.id)).toEqual([-1, -2])
  expect(result.current.isAttachmentReadyToSend).toBe(true)
})

test('cancelling one same-named upload does not abort its peer or publish a late result', async () => {
  vi.spyOn(imageValidation, 'inspectImageFile')
    .mockResolvedValueOnce({ image_width: 100, image_height: 100, previewUrl: 'blob:first' })
    .mockResolvedValueOnce({ image_width: 100, image_height: 100, previewUrl: 'blob:second' })
  const revoke = vi.spyOn(URL, 'revokeObjectURL')
  const pending: { signal?: AbortSignal; resolve: (attachment: Attachment) => void }[] = []
  const upload = vi.fn((_file, _progress, signal) => new Promise<Attachment>(resolve => pending.push({ signal, resolve })))
  const { result, unmount } = renderHook(() => useWorkbenchAttachments({ uploadAttachment: upload }))
  let selected!: Promise<void>
  act(() => {
    selected = result.current.handleFileSelect([
      new File(['one'], 'same.png', { type: 'image/png' }),
      new File(['two'], 'same.png', { type: 'image/png' }),
    ])
  })
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(2))
  act(() => result.current.cancelUpload([...result.current.uploadingFiles.keys()][0]))
  expect(pending[0].signal?.aborted).toBe(true)
  expect(pending[1].signal?.aborted).toBe(false)
  await act(async () => {
    pending[1].resolve({ id: -2, filename: 'same.png', status: 'ready' } as Attachment)
    pending[0].resolve({ id: -1, filename: 'same.png', status: 'ready', local_preview_url: 'blob:late' } as Attachment)
    await selected
  })
  expect(result.current.attachments.map(a => a.id)).toEqual([-2])
  expect(result.current.isAttachmentReadyToSend).toBe(true)
  expect(revoke).toHaveBeenCalledWith('blob:first')
  expect(revoke).toHaveBeenCalledWith('blob:late')
  expect(revoke).not.toHaveBeenCalledWith('blob:second')
  unmount()
  expect(revoke).toHaveBeenCalledWith('blob:second')
})

test('a late PNG upload stays with its blank target before account scopes are registered', async () => {
  vi.spyOn(imageValidation, 'inspectImageFile').mockResolvedValue({
    image_width: 32, image_height: 32, previewUrl: 'blob:target-a',
  })
  let finish!: (attachment: Attachment) => void
  const upload = vi.fn(() => new Promise<Attachment>(resolve => { finish = resolve }))
  const a = 'device-a:blank:[null,"/workspace"]'
  const b = 'device-b:blank:[null,"/workspace"]'
  const { result, rerender } = renderHook(
    (memoryTargetKey: string) => useWorkbenchAttachments({
      scopeKey: 'blank:0', memoryTargetKey, uploadAttachment: upload,
    }),
    { initialProps: a },
  )
  let pending!: Promise<void>
  act(() => {
    pending = result.current.handleFileSelect(new File(['image'], 'clipboard.png', { type: 'image/png' }))
  })
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(1))
  rerender(b)
  const uploadingOnB = result.current.isUploading
  const imageB = { ...restoredImage, id: -2, runtime_device_id: 'device-b' }
  act(() => result.current.addExistingAttachment(imageB))
  await act(async () => {
    finish({ ...restoredImage, id: -1, runtime_device_id: 'device-a' })
    await pending
  })
  expect(result.current.attachments).toEqual([imageB])
  expect(uploadingOnB).toBe(false)
  rerender(a)
  expect(result.current.attachments.map(file => file.id)).toEqual([-1])
  expect(result.current.isUploading).toBe(false)
  act(() => result.current.invalidateScopes(key => key === 'blank:0'))
  expect(result.current.attachments).toEqual([])
  rerender(b)
  expect(result.current.attachments).toEqual([])
})

test('a stale scope reset cannot cancel an upload in the newly opened conversation', async () => {
  let signal: AbortSignal | undefined
  let resolve!: (attachment: Attachment) => void
  const upload = vi.fn((_file, _progress, uploadSignal) => {
    signal = uploadSignal
    return new Promise<Attachment>(done => {
      resolve = done
    })
  })
  const { result, rerender } = renderHook(
    ({ scope }) => useWorkbenchAttachments({ scopeKey: scope, uploadAttachment: upload }),
    { initialProps: { scope: 'draft' } }
  )
  const resetDraft = result.current.resetAttachments
  rerender({ scope: 'thread' })
  let pending!: Promise<void>
  act(() => {
    pending = result.current.handleFileSelect(
      new File(['text'], 'same.txt', { type: 'text/plain' })
    )
  })
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(1))
  act(() => resetDraft())
  expect(signal?.aborted).toBe(false)
  await act(async () => {
    resolve({ id: -1, filename: 'same.txt', status: 'ready' } as Attachment)
    await pending
  })
  expect(result.current.attachments).toHaveLength(1)
  expect(result.current.isUploading).toBe(false)
})

test('a send acknowledgement only consumes its submitted attachments', () => {
  const { result } = renderHook(() => useWorkbenchAttachments())
  act(() =>
    result.current.addExistingAttachment({
      id: -1,
      filename: 'submitted.png',
      status: 'ready',
    } as Attachment)
  )
  const consume = result.current.resetAttachments
  act(() =>
    result.current.addExistingAttachment({
      id: -2,
      filename: 'next.png',
      status: 'ready',
    } as Attachment)
  )
  act(() => consume([-1]))
  expect(result.current.attachments.map(attachment => attachment.id)).toEqual([-2])
})

test('image exceeding the local preparation limit is rejected before upload', async () => {
  const upload = vi.fn()
  const { result } = renderHook(() => useWorkbenchAttachments({ uploadAttachment: upload }))
  const file = new File(['fixture'], 'large.png', { type: 'image/png' })
  Object.defineProperty(file, 'size', { value: 51 * 1024 * 1024 })
  await act(async () => {
    await result.current.handleFileSelect(file)
  })
  expect(upload).not.toHaveBeenCalled()
  expect(result.current.isAttachmentReadyToSend).toBe(false)
  expect([...result.current.errors.values()]).toEqual([
    expect.objectContaining({ filename: 'large.png' }),
  ])
})

test('only the converted file reaches the upload and retained preview cache', async () => {
  const original = new File(['source'], 'large.png', { type: 'image/png' })
  const copy = new File(['converted'], 'large.webp', { type: 'image/webp' })
  vi.spyOn(imageValidation, 'inspectImageFile').mockResolvedValue({
    image_width: 3000, image_height: 4000, previewUrl: 'blob:converted', uploadFile: copy,
  })
  const upload = vi.fn(async (file: File) => ({
    ...restoredImage, filename: file.name, file_size: file.size, mime_type: file.type,
  }))
  const { result } = renderHook(() => useWorkbenchAttachments({ uploadAttachment: upload }))
  await act(async () => result.current.handleFileSelect(original))
  expect(upload.mock.calls[0][0]).toBe(copy)
  const [attachment] = result.current.attachments
  expect(attachmentImageFile(attachment)).toBe(copy)
  expect(attachment).toMatchObject({
    filename: 'large.webp', mime_type: 'image/webp', file_size: copy.size,
    image_width: 3000, image_height: 4000, local_preview_url: 'blob:converted',
  })
  expect(result.current.isAttachmentReadyToSend).toBe(true)
})
