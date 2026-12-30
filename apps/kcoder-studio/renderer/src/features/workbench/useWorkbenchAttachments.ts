import { isWorkspaceImageFile } from '@/lib/workspace-path-transfer'
import { imageSourceLimitError, inspectImageFile } from '@/lib/imageValidation'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Attachment, AttachmentUploadProgress, MultiAttachmentUploadState } from '@/types/api'
import {
  deleteAttachment as defaultDeleteAttachment,
  isValidFileSize,
  MAX_FILE_SIZE,
  uploadAttachment as defaultUploadAttachment,
} from '@/api/attachments'
import { readTextAttachmentMetadata, releaseAttachmentPreview, rememberAttachmentImageFile } from '@/lib/attachments'
import { abortable } from '@/lib/abortable'
import i18n from '@/i18n'
import {
  readComposerDraftAttachments,
  writeComposerDraftAttachments,
  type ComposerDraftAttachmentScope,
} from './pendingInputStorage'

interface UseWorkbenchAttachmentsOptions {
  uploadAttachment?: (
    file: File,
    onProgress?: (progress: number) => void,
    signal?: AbortSignal
  ) => Promise<Attachment>
  deleteAttachment?: (attachmentId: number) => Promise<void>
  scopeKey?: string
  /** Keep pending uploads separate until the account can own a persisted draft. */
  memoryTargetKey?: string
  /** Only target-independent uploads in the same hosted blank draft may follow a project selection. */
  hostedDraftOwner?: string
  draftScope?: ComposerDraftAttachmentScope
  verifyRecoveredAttachment?: (attachment: Attachment, signal: AbortSignal) => Promise<'available' | 'expired' | 'changed'>
}

const DEFAULT_ATTACHMENT_SCOPE_KEY = 'default'
const RECOVERED_ERROR_PREFIX = 'recovered:'
const MAX_RECOVERY_CHECKS = 2

type RecoveryStatus = 'checking' | 'available' | 'unavailable' | 'expired' | 'changed'
const recoveryErrors = {
  unavailable: 'common:attachment_recovery_unavailable',
  expired: 'common:attachment_recovery_expired',
  changed: 'common:attachment_recovery_changed',
} as const
type AttachmentSelectionState = MultiAttachmentUploadState & { recovery: ReadonlyMap<Attachment, RecoveryStatus> }

function emptyAttachmentState(): AttachmentSelectionState {
  return {
    attachments: [],
    uploadingFiles: new Map(),
    errors: new Map(),
    recovery: new Map(),
  }
}

function discardAttachments(current: AttachmentSelectionState, ids: ReadonlySet<number>): AttachmentSelectionState {
  const attachments = current.attachments.filter(file => !ids.has(file.id))
  if (attachments.length === current.attachments.length) return current
  const recovery = new Map(current.recovery)
  for (const file of recovery.keys()) if (ids.has(file.id)) recovery.delete(file)
  return { ...current, attachments, recovery }
}

function isHostedUpload(file: Attachment): boolean {
  return file.id > 0 && file.status === 'ready' && !file.local_path && !file.runtime_device_id &&
    !file.runtime_workspace_path && !file.runtime_thread_id && !file.subtask_id && !file.ui_group_id &&
    (!file.local_preview_url || file.local_preview_url.startsWith('blob:'))
}

export function useWorkbenchAttachments(options: UseWorkbenchAttachmentsOptions = {}) {
  const uploadAttachment = options.uploadAttachment ?? defaultUploadAttachment
  const deleteAttachment = options.deleteAttachment ?? defaultDeleteAttachment
  const draftScope = options.draftScope
  const hostedDraftOwner = draftScope ? undefined : options.hostedDraftOwner
  const verifyRecoveredAttachment = options.verifyRecoveredAttachment
  const scopeKey = JSON.stringify([options.scopeKey ?? DEFAULT_ATTACHMENT_SCOPE_KEY,
    draftScope?.key ?? options.memoryTargetKey, draftScope?.accountScope, draftScope?.recover, hostedDraftOwner])
  const [stateByScope, setStateByScope] = useState<Record<string, AttachmentSelectionState>>({})
  const draftBindings = useRef(new Map<string, { scope: ComposerDraftAttachmentScope; saved?: Attachment[] }>())
  const uploadControllersRef = useRef(new Map<string, AbortController>())
  const readyPreviews = useRef(new Map<string, { scopeKey: string; attachmentId: number }>())
  const selectionOrder = useRef({ next: 0, attachments: new WeakMap<Attachment, number>() })
  const scopeGeneration = useRef(new Map<string, number>())
  const generation = scopeGeneration.current.get(scopeKey) ?? 0
  const initialState = useMemo((): AttachmentSelectionState => {
    const attachments = draftScope ? readComposerDraftAttachments(draftScope) : []
    return {
      ...emptyAttachmentState(), attachments,
      recovery: new Map(verifyRecoveredAttachment ? attachments.map(file => [file, 'checking']) : []),
    }
  }, [draftScope, verifyRecoveredAttachment])
  const state = stateByScope[scopeKey] ?? initialState
  const previousSelection = useRef({ scopeKey, hostedDraftOwner })
  useLayoutEffect(() => {
    const previous = previousSelection.current
    previousSelection.current = { scopeKey, hostedDraftOwner }
    if (!hostedDraftOwner || previous.hostedDraftOwner !== hostedDraftOwner || previous.scopeKey === scopeKey) return
    const source = stateByScope[previous.scopeKey]
    if (!source) return
    const uploads = source.attachments.filter(file =>
      isHostedUpload(file) && !state.attachments.some(item => item.id === file.id))
    if (!uploads.length) return
    for (const file of uploads) {
      const preview = file.local_preview_url && readyPreviews.current.get(file.local_preview_url)
      if (preview && preview.scopeKey === previous.scopeKey) preview.scopeKey = scopeKey
    }
    const ids = new Set(uploads.map(file => file.id))
    setStateByScope(current => {
      if (current[previous.scopeKey] !== source) return current
      const target = current[scopeKey] ?? initialState
      return {
        ...current,
        [previous.scopeKey]: discardAttachments(source, ids),
        [scopeKey]: { ...target, attachments: [...target.attachments, ...uploads] },
      }
    })
  }, [hostedDraftOwner, initialState, scopeKey, state.attachments, stateByScope])
  const isCurrentScope = useCallback(
    () => (scopeGeneration.current.get(scopeKey) ?? 0) === generation,
    [generation, scopeKey]
  )

  const retainPreview = useCallback((attachment: Attachment) => {
    const url = attachment.local_preview_url
    if (url?.startsWith('blob:')) readyPreviews.current.set(url, { scopeKey, attachmentId: attachment.id })
  }, [scopeKey])

  const releasePreviews = useCallback((matches: (scope: string, attachmentId: number) => boolean) => {
    for (const [url, owner] of readyPreviews.current) {
      if (!matches(owner.scopeKey, owner.attachmentId)) continue
      URL.revokeObjectURL(url)
      readyPreviews.current.delete(url)
    }
  }, [])

  useEffect(
    () => () => {
      uploadControllersRef.current.forEach(controller => controller.abort())
      uploadControllersRef.current.clear()
      releasePreviews(() => true)
    },
    [releasePreviews]
  )

  useEffect(() => {
    const previous = draftBindings.current.get(scopeKey)
    if (draftScope && !previous) {
      // A new blank task replaces the previous writer for this one workspace.
      // A late upload or send acknowledgement must not alter its newer draft.
      if (draftScope.lifetime === 'window') {
        for (const [key, { scope }] of draftBindings.current) {
          if (scope.lifetime === 'window' && scope.key === draftScope.key &&
              scope.accountScope === draftScope.accountScope) draftBindings.current.delete(key)
        }
      }
      draftBindings.current.set(scopeKey, { scope: draftScope })
      if (!draftScope.recover && !stateByScope[scopeKey]) writeComposerDraftAttachments(draftScope, [])
    }
    for (const [key, draftState] of Object.entries(stateByScope)) {
      const binding = draftBindings.current.get(key)
      if (!binding || binding.saved === draftState.attachments) continue
      if (key === scopeKey && (draftScope?.accountScope !== binding.scope.accountScope || draftScope?.key !== binding.scope.key)) continue
      writeComposerDraftAttachments(binding.scope, draftState.attachments)
      binding.saved = draftState.attachments
    }
  }, [draftScope, scopeKey, stateByScope])

  const updateScopeState = useCallback(
    (updater: (current: AttachmentSelectionState) => AttachmentSelectionState) => {
      setStateByScope(currentByScope => {
        if (!isCurrentScope()) return currentByScope
        const current = currentByScope[scopeKey] ?? initialState
        const next = updater(current)
        if (next === current) return currentByScope
        return {
          ...currentByScope,
          [scopeKey]: next,
        }
      })
    },
    [initialState, isCurrentScope, scopeKey]
  )

  const { recovery } = state
  const activeChecks = useRef(new Map<Attachment, AbortController>())
  useEffect(() => {
    const checks = activeChecks.current
    return () => {
      for (const controller of checks.values()) controller.abort()
      checks.clear()
    }
  }, [scopeKey, generation, verifyRecoveredAttachment])

  useEffect(() => {
    if (!verifyRecoveredAttachment) return
    const checks = activeChecks.current
    for (const [file, controller] of checks) {
      if (recovery.get(file) === 'checking') continue
      if (!recovery.has(file)) controller.abort()
      checks.delete(file)
    }
    for (const [file, status] of recovery) {
      if (checks.size >= MAX_RECOVERY_CHECKS) break
      if (status !== 'checking' || checks.has(file)) continue
      const controller = new AbortController()
      checks.set(file, controller)
      void verifyRecoveredAttachment(file, controller.signal)
        .catch(() => 'unavailable' as const)
        .then(outcome => {
          if (controller.signal.aborted) return
          updateScopeState(current => {
            if (current.recovery.get(file) !== 'checking') return current
            return { ...current, recovery: new Map(current.recovery).set(file, outcome) }
          })
        })
    }
  }, [recovery, updateScopeState, verifyRecoveredAttachment])

  const invalidateScopes = useCallback(
    (matches: (key: string) => boolean) => {
      const matchesOwnedScope = (key: string) => matches(JSON.parse(key)[0] as string)
      const keys = new Set([...Object.keys(stateByScope), scopeKey])
      for (const owner of readyPreviews.current.values()) keys.add(owner.scopeKey)
      for (const [key, controller] of uploadControllersRef.current) {
        const uploadScope = JSON.parse(key)[0] as string
        if (!matchesOwnedScope(uploadScope)) continue
        keys.add(uploadScope)
        controller.abort()
        uploadControllersRef.current.delete(key)
      }
      for (const key of keys)
        if (matchesOwnedScope(key)) {
          scopeGeneration.current.set(key, (scopeGeneration.current.get(key) ?? 0) + 1)
          draftBindings.current.delete(key)
        }
      releasePreviews(matchesOwnedScope)
      setStateByScope(current =>
        Object.fromEntries(Object.entries(current).filter(([key]) => !matchesOwnedScope(key)))
      )
    },
    [releasePreviews, scopeKey, stateByScope]
  )

  const attachmentErrors = useMemo(() => {
    const errors = new Map(state.errors)
    for (const file of state.attachments) {
      const status = recovery.get(file)
      if (status === 'unavailable' || status === 'expired' || status === 'changed') errors.set(`${RECOVERED_ERROR_PREFIX}${file.id}`, {
        filename: file.filename,
        message: i18n.t(recoveryErrors[status]),
      })
    }
    return errors
  }, [recovery, state.attachments, state.errors])
  const isUploading = state.uploadingFiles.size > 0 || state.attachments.some(file => recovery.get(file) === 'checking')
  const attachments = useMemo(() => recovery.size === 0 ? state.attachments :
    state.attachments.filter(file => !recovery.has(file) || recovery.get(file) === 'available'), [recovery, state.attachments])
  const isAttachmentReadyToSend = useMemo(
    () =>
      !isUploading &&
      attachmentErrors.size === 0 &&
      state.attachments.every(attachment => attachment.status === 'ready'),
    [isUploading, state.attachments, attachmentErrors.size]
  )

  const addExistingAttachment = useCallback(
    (attachment: Attachment) => {
      if (!isCurrentScope()) {
        releaseAttachmentPreview(attachment)
        return
      }
      retainPreview(attachment)
      if (!selectionOrder.current.attachments.has(attachment))
        selectionOrder.current.attachments.set(attachment, selectionOrder.current.next++)
      updateScopeState(current => {
        if (current.attachments.some(item => item.id === attachment.id)) return current
        return {
          ...current,
          attachments: [...current.attachments, attachment],
        }
      })
    },
    [isCurrentScope, retainPreview, updateScopeState]
  )

  const cancelUpload = useCallback(
    (fileId: string) => {
      if (fileId.startsWith(RECOVERED_ERROR_PREFIX)) {
        const id = Number(fileId.slice(RECOVERED_ERROR_PREFIX.length))
        updateScopeState(current => discardAttachments(current, new Set([id])))
        return
      }
      const controllerKey = JSON.stringify([scopeKey, fileId])
      uploadControllersRef.current.get(controllerKey)?.abort()
      uploadControllersRef.current.delete(controllerKey)
      updateScopeState(current => {
        if (!current.uploadingFiles.has(fileId) && !current.errors.has(fileId)) return current
        const uploadingFiles = new Map(current.uploadingFiles)
        const errors = new Map(current.errors)
        uploadingFiles.delete(fileId)
        errors.delete(fileId)
        return { ...current, uploadingFiles, errors }
      })
    },
    [scopeKey, updateScopeState]
  )

  const uploadOne = useCallback(
    async (file: File) => {
      if (!isCurrentScope()) return
      const order = selectionOrder.current.next++
      const fileId = String(order)
      const controllerKey = JSON.stringify([scopeKey, fileId])
      const controller = new AbortController()
      uploadControllersRef.current.set(controllerKey, controller)

      updateScopeState(current => {
        const uploadingFiles = new Map(current.uploadingFiles)
        uploadingFiles.set(fileId, {
          file,
          progress: 0,
          cancel: () => cancelUpload(fileId),
        })
        return { ...current, uploadingFiles }
      })

      const imageError = isWorkspaceImageFile(file) ? imageSourceLimitError(file.size) : undefined
      if (imageError || !isValidFileSize(file.size)) {
        updateScopeState(current => {
          const uploadingFiles = new Map(current.uploadingFiles)
          uploadingFiles.delete(fileId)
          const errors = new Map(current.errors)
          errors.set(
            fileId,
            { filename: file.name, message: imageError ?? i18n.t('common:attachment_too_large', { max: MAX_FILE_SIZE / (1024 * 1024) }) }
          )
          return { ...current, uploadingFiles, errors }
        })
        uploadControllersRef.current.delete(controllerKey)
        return
      }

      const updateUpload = (patch: Partial<Pick<AttachmentUploadProgress, 'progress' | 'previewUrl'>>) => {
        if (uploadControllersRef.current.get(controllerKey) !== controller) return
        updateScopeState(current => {
          const existing = current.uploadingFiles.get(fileId)
          if (!existing) return current
          const uploadingFiles = new Map(current.uploadingFiles)
          uploadingFiles.set(fileId, { ...existing, ...patch })
          return { ...current, uploadingFiles }
        })
      }

      let previewUrl: string | undefined
      let uncommittedAttachment: Attachment | undefined
      try {
        // Let React draw the placeholder card before reading and serializing a large file so the main thread does not appear frozen.
        await new Promise<void>(resolve => window.setTimeout(resolve, 0))
        if (controller.signal.aborted) return
        const imageMetadata = await inspectImageFile(file, controller.signal, url =>
          updateUpload({ previewUrl: url })
        )
        previewUrl = imageMetadata?.previewUrl
        if (controller.signal.aborted) return
        const uploadFile = imageMetadata?.uploadFile ?? file
        const textMetadataPromise = readTextAttachmentMetadata(uploadFile)
        const pending = uploadAttachment(
          uploadFile,
          progress => updateUpload({ progress }),
          controller.signal
        ).then(attachment => {
          if (controller.signal.aborted) releaseAttachmentPreview(attachment)
          else uncommittedAttachment = attachment
          return attachment
        })
        const attachment = await abortable(pending, controller.signal)
        if (controller.signal.aborted) return
        const textMetadata = await abortable(textMetadataPromise, controller.signal)
        if (controller.signal.aborted) return
        const imageAttachment = imageMetadata ? {
          ...attachment,
          image_width: imageMetadata.image_width,
          image_height: imageMetadata.image_height,
          local_preview_url: previewUrl ?? attachment.local_preview_url,
        } : attachment
        const enrichedAttachment = textMetadata
          ? {
              ...imageAttachment,
              text_preview: attachment.text_preview ?? textMetadata.text_preview,
              text_content: attachment.text_content ?? textMetadata.text_content,
              text_length: attachment.text_length ?? textMetadata.text_length,
            }
          : imageAttachment
        if (attachment.local_preview_url !== enrichedAttachment.local_preview_url) {
          releaseAttachmentPreview(attachment)
        }
        if (imageMetadata) rememberAttachmentImageFile(enrichedAttachment, uploadFile)
        retainPreview(enrichedAttachment)
        previewUrl = undefined
        uncommittedAttachment = undefined
        selectionOrder.current.attachments.set(enrichedAttachment, order)

        updateScopeState(current => {
          const uploadingFiles = new Map(current.uploadingFiles)
          uploadingFiles.delete(fileId)
          return {
            ...current,
            attachments: [...current.attachments, enrichedAttachment].sort((a, b) =>
              (selectionOrder.current.attachments.get(a) ?? -1) - (selectionOrder.current.attachments.get(b) ?? -1)),
            uploadingFiles,
          }
        })
      } catch (error) {
        if (controller.signal.aborted) return
        updateScopeState(current => {
          const uploadingFiles = new Map(current.uploadingFiles)
          const errors = new Map(current.errors)
          uploadingFiles.delete(fileId)
          errors.set(fileId, { filename: file.name, message: error instanceof Error ? error.message : 'Upload failed' })
          return { ...current, uploadingFiles, errors }
        })
      } finally {
        if (previewUrl) URL.revokeObjectURL(previewUrl)
        if (uncommittedAttachment) releaseAttachmentPreview(uncommittedAttachment)
        uploadControllersRef.current.delete(controllerKey)
      }
    },
    [cancelUpload, isCurrentScope, retainPreview, scopeKey, updateScopeState, uploadAttachment]
  )

  const handleFileSelect = useCallback(
    async (files: File | File[]) => {
      const fileList = Array.isArray(files) ? files : [files]
      await Promise.all(fileList.map(file => uploadOne(file)))
    },
    [uploadOne]
  )

  const removeAttachment = useCallback(
    async (attachmentId: number) => {
      if (!isCurrentScope()) return
      const attachment = state.attachments.find(item => item.id === attachmentId)
      const attachmentsToRemove = attachment?.ui_group_id
        ? state.attachments.filter(item => item.ui_group_id === attachment.ui_group_id)
        : attachment
          ? [attachment]
          : []
      const idsToRemove = new Set(attachmentsToRemove.map(item => item.id))
      releasePreviews((scope, id) => scope === scopeKey && idsToRemove.has(id))
      updateScopeState(current => discardAttachments(current, idsToRemove))
      await Promise.all(
        attachmentsToRemove.filter(item => item.id > 0).map(item => deleteAttachment(item.id))
      )
    },
    [deleteAttachment, isCurrentScope, releasePreviews, scopeKey, state.attachments, updateScopeState]
  )

  const resetAttachments = useCallback(
    (submittedIds?: readonly number[]) => {
      if (!isCurrentScope()) return
      if (submittedIds) {
        const submitted = new Set(submittedIds)
        releasePreviews((scope, id) => scope === scopeKey && submitted.has(id))
        updateScopeState(current => discardAttachments(current, submitted))
        return
      }
      for (const [key, controller] of uploadControllersRef.current) {
        if (JSON.parse(key)[0] !== scopeKey) continue
        controller.abort()
        uploadControllersRef.current.delete(key)
      }
      releasePreviews(scope => scope === scopeKey)
      updateScopeState(current => ({
        ...current,
        attachments: [],
        uploadingFiles: new Map(),
        errors: new Map(),
        recovery: new Map(),
      }))
    },
    [isCurrentScope, releasePreviews, scopeKey, updateScopeState]
  )

  return {
    state,
    attachments,
    uploadingFiles: state.uploadingFiles,
    errors: attachmentErrors,
    isUploading,
    isAttachmentReadyToSend,
    handleFileSelect,
    cancelUpload,
    addExistingAttachment,
    removeAttachment,
    resetAttachments,
    invalidateScopes,
  }
}
