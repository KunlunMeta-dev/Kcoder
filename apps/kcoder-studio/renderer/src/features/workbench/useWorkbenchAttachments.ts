import { inspectImageFile } from '@/lib/imageValidation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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

interface UseWorkbenchAttachmentsOptions {
  uploadAttachment?: (
    file: File,
    onProgress?: (progress: number) => void,
    signal?: AbortSignal
  ) => Promise<Attachment>
  deleteAttachment?: (attachmentId: number) => Promise<void>
  scopeKey?: string
}

const DEFAULT_ATTACHMENT_SCOPE_KEY = 'default'

function emptyAttachmentState(): MultiAttachmentUploadState {
  return {
    attachments: [],
    uploadingFiles: new Map(),
    errors: new Map(),
  }
}

export function useWorkbenchAttachments(options: UseWorkbenchAttachmentsOptions = {}) {
  const uploadAttachment = options.uploadAttachment ?? defaultUploadAttachment
  const deleteAttachment = options.deleteAttachment ?? defaultDeleteAttachment
  const scopeKey = options.scopeKey ?? DEFAULT_ATTACHMENT_SCOPE_KEY
  const [stateByScope, setStateByScope] = useState<Record<string, MultiAttachmentUploadState>>({})
  const uploadControllersRef = useRef(new Map<string, AbortController>())
  const readyPreviews = useRef(new Map<string, { scopeKey: string; attachmentId: number }>())
  const selectionOrder = useRef({ next: 0, attachments: new WeakMap<Attachment, number>() })
  const scopeGeneration = useRef(new Map<string, number>())
  const generation = scopeGeneration.current.get(scopeKey) ?? 0
  const state = stateByScope[scopeKey] ?? emptyAttachmentState()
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

  const updateScopeState = useCallback(
    (updater: (current: MultiAttachmentUploadState) => MultiAttachmentUploadState) => {
      setStateByScope(currentByScope => {
        if (!isCurrentScope()) return currentByScope
        const current = currentByScope[scopeKey] ?? emptyAttachmentState()
        const next = updater(current)
        if (next === current) return currentByScope
        return {
          ...currentByScope,
          [scopeKey]: next,
        }
      })
    },
    [isCurrentScope, scopeKey]
  )

  const invalidateScopes = useCallback(
    (matches: (key: string) => boolean) => {
      const keys = new Set([...Object.keys(stateByScope), scopeKey])
      for (const owner of readyPreviews.current.values()) keys.add(owner.scopeKey)
      for (const [key, controller] of uploadControllersRef.current) {
        const uploadScope = JSON.parse(key)[0] as string
        if (!matches(uploadScope)) continue
        keys.add(uploadScope)
        controller.abort()
        uploadControllersRef.current.delete(key)
      }
      for (const key of keys)
        if (matches(key)) {
          scopeGeneration.current.set(key, (scopeGeneration.current.get(key) ?? 0) + 1)
        }
      releasePreviews(matches)
      setStateByScope(current =>
        Object.fromEntries(Object.entries(current).filter(([key]) => !matches(key)))
      )
    },
    [releasePreviews, scopeKey, stateByScope]
  )

  const isUploading = state.uploadingFiles.size > 0
  const isAttachmentReadyToSend = useMemo(
    () =>
      !isUploading &&
      state.errors.size === 0 &&
      state.attachments.every(attachment => attachment.status === 'ready'),
    [isUploading, state.attachments, state.errors]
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

      if (!isValidFileSize(file.size)) {
        updateScopeState(current => {
          const uploadingFiles = new Map(current.uploadingFiles)
          uploadingFiles.delete(fileId)
          const errors = new Map(current.errors)
          errors.set(
            fileId,
            { filename: file.name, message: i18n.t('common:attachment_too_large', { max: MAX_FILE_SIZE / (1024 * 1024) }) }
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
        const textMetadataPromise = readTextAttachmentMetadata(file)
        const pending = uploadAttachment(
          file,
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
        if (imageMetadata) rememberAttachmentImageFile(enrichedAttachment, file)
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
      updateScopeState(current => ({
        ...current,
        attachments: current.attachments.filter(attachment => !idsToRemove.has(attachment.id)),
      }))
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
        updateScopeState(current => ({
          ...current,
          attachments: current.attachments.filter(attachment => !submitted.has(attachment.id)),
        }))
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
      }))
    },
    [isCurrentScope, releasePreviews, scopeKey, updateScopeState]
  )

  return {
    state,
    attachments: state.attachments,
    uploadingFiles: state.uploadingFiles,
    errors: state.errors,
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
