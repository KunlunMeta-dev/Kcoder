import { lazy, Suspense, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { ExecutorCommandClient } from '@/api/executorAccess'
import { Button } from '@/components/ui/button'
import { PreviewSaveAs } from '@/components/common/PreviewSaveAs'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { WorkspaceTextFileEditor } from '@/components/layout/workspace-panels/WorkspaceTextFileEditor'
import { WorkspaceBrowserDocument } from '@/components/layout/workspace-panels/WorkspaceBrowserDocument'
import { ExternalDocumentFrame } from './ExternalDocumentFrame'
import { offerExternalFileDock } from './externalFileDock'
import { useTranslation } from '@/hooks/useTranslation'
import { captureAccountContextRevision, listenAccountContextChanges } from '@/kcoder/accountContextEvents'
import { desktopHost, type DesktopFileOpenBinding, type DesktopFileOpenStatus } from '@/kcoder/desktopHost'
import { hasRenderedExternalTextPreview, localExternalFilePreview, locateExternalFile, readExternalFile, type ExternalFilePreview } from './externalFileOpen'
import type { HtmlMediaReader } from '@/lib/workspace-html-media'
import { htmlMediaReference, workspaceExternalFileFormat, WORKSPACE_EXTERNAL_FILE_TEXT_MAX_BYTES } from '../../../shared/workspaceFileFormats.mjs'

const ExternalTextPreview = lazy(() => import('./ExternalTextPreview').then(module => ({
  default: module.ExternalTextPreview,
})))

type ActivePreview = {
  id: string
  deliveryId: string
  file: ExternalFilePreview
  acknowledged?: boolean
  readMedia?: HtmlMediaReader
  save?: (content: string) => Promise<void>
  settle: (status: DesktopFileOpenStatus) => void
  dismiss: () => void
  onDocumentSettled: (ready: boolean) => void
}

const saveFailures = new Map([
  ['too_large', { message: 'workbench.external_file_too_large', canRetry: true }],
  ['invalid_utf8', { message: 'workbench.external_file_invalid_utf8', canRetry: true }],
  ['save_busy', { message: 'workbench.external_file_save_busy', canRetry: true }],
  ['changed', { message: 'workbench.external_file_save_conflict', canRetry: false }],
  ['edit_unavailable', { message: 'workbench.external_file_edit_unavailable', canRetry: false }],
])

export function ExternalFileOpenPreview({
  commands,
  onError,
}: {
  commands?: ExecutorCommandClient
  onError?: (message: string) => void
}) {
  const { t } = useTranslation('common')
  const describeFailure = useEffectEvent((error: unknown) => {
    const code = String(error).match(/external_file_([a-z0-9_]+)/)?.[1]
    switch (code) {
      case 'outside_workspace':
        return t('workbench.external_file_outside_workspace')
      case 'too_large':
        return t('workbench.external_file_too_large')
      case 'invalid_utf8':
        return t('workbench.external_file_invalid_utf8')
      case 'unsupported_type':
      case 'unsupported':
      case 'not_local':
        return t('workbench.external_file_unsupported')
      case 'ambiguous':
        return t('workbench.external_file_ambiguous')
      default:
        return t('workbench.external_file_unavailable')
    }
  })
  const [preview, setPreview] = useState<ActivePreview | null>(null)
  const [notice, setNotice] = useState<{ name: string; dismiss: () => void; error?: string } | null>(null)

  useEffect(() => {
    const host = desktopHost()
    const take = host?.takeFileOpenRequests
    const bind = host?.bindFileOpenRequest
    const readLocal = host?.readLocalFileOpen
    const saveLocal = host?.saveLocalFileOpen
    const releaseLocal = host?.releaseLocalFileOpen
    const acknowledge = host?.acknowledgeFileOpen
    if (!take || !acknowledge || !host.onFileOpen) return
    // The bootstrap consumer owns Windows requests. The workbench only
    // consumes the workspace-bound queue when the desktop has no local reader.
    if (commands ? readLocal || !bind : !readLocal) return

    let live = true
    let draining = false
    let again = false
    let closeCurrent: (() => void) | undefined
    let currentTarget: string | undefined
    let waitForClose: Promise<void> | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let ack: Parameters<typeof acknowledge>[0] | undefined
    const isLive = () => live && desktopHost() === host
    const drain = async () => {
      if (draining) {
        again = true
        return
      }
      draining = true
      try {
        while (isLive()) {
          again = false
          const pendingAck = ack
          if (pendingAck) {
            // Resubmit only the acknowledgement for the original delivery. Do
            // not reread an accepted file after an unknown acknowledgement.
            try {
              const receipt = await acknowledge(pendingAck)
              if (pendingAck.status === 'opened' && receipt.status !== 'opened') {
                throw new Error('external_file_unavailable')
              }
              ack = undefined
              if (pendingAck.status === 'opened' && isLive()) {
                setPreview(current =>
                  current?.id === pendingAck.id && current.deliveryId === pendingAck.deliveryId
                    ? { ...current, acknowledged: true }
                    : current
                )
              }
            } catch (error) {
              const [current] = await take()
              if (!current || (current.id === pendingAck.id && current.deliveryId === pendingAck.deliveryId && !current.error)) {
                throw error
              }
              // Desktop has retired this delivery. Its replacement may only
              // receive the new acknowledgement, never the old file contents.
              ack = undefined
              closeCurrent?.()
            }
          }
          await waitForClose
          waitForClose = undefined
          closeCurrent = undefined
          currentTarget = undefined
          const [request] = await take()
          if (!isLive() || !request) break

          let binding: DesktopFileOpenBinding | undefined
          let status: DesktopFileOpenStatus = 'rejected'
          let readCancelled = false
          let releaseView: (() => void) | undefined
          const name = request.path.split(/[\\/]/).at(-1) || 'KCoder Studio'
          try {
            if (request.error) throw new Error(`external_file_${request.error}`)
            setPreview(null)
            let isSourceCurrent = () => true
            const cancelRead = () => {
              readCancelled = true
              if (isLive()) setNotice(null)
            }
            closeCurrent = cancelRead
            const isCurrent = () => !readCancelled && isLive() && isSourceCurrent()
            const identity = { id: request.id, deliveryId: request.deliveryId }
            let file: ExternalFilePreview
            let save: ActivePreview['save']
            let readMedia: HtmlMediaReader | undefined
            if (request.localPreview === true && readLocal) {
              setNotice({ name, dismiss: cancelRead })
              const { bytes, editable } = await readLocal(identity)
              const readLocalMedia = host.readLocalHtmlMedia
              if (readLocalMedia && /\.html?$/i.test(request.path)) {
                readMedia = async (source, signal, reserve) => {
                  const ref = htmlMediaReference(source)
                  if (!ref || signal.aborted || !isCurrent()) throw new Error('external_file_unavailable')
                  const bytes = await readLocalMedia({ ...identity, source })
                  if (signal.aborted || !isCurrent()) throw new Error('external_file_cancelled')
                  reserve(bytes.byteLength)
                  return new Blob([bytes], { type: ref.mimeType })
                }
              }
              if ((editable === true || readMedia) && releaseLocal) {
                let released = false
                releaseView = () => {
                  if (released) return
                  released = true
                  void releaseLocal(identity).catch(() => {})
                }
              }
              if (!isCurrent()) throw new Error('external_file_cancelled')
              file = localExternalFilePreview(request.path, bytes)
              if (editable && releaseView && saveLocal && file.kind !== 'document') {
                save = async content => {
                  if (!isCurrent()) throw new Error('external_file_edit_unavailable')
                  await saveLocal({ ...identity, content })
                }
              }
            } else if (commands && bind) {
              const accountIsCurrent = captureAccountContextRevision()
              const located = await locateExternalFile(commands.executeCommand, request)
              const { serverId, workspaceRoot, rootIdentity } = located.location
              currentTarget = serverId
              const sourceIsCurrent = commands.captureReadSource?.(serverId)
              isSourceCurrent = () => accountIsCurrent(serverId) && (sourceIsCurrent?.() ?? true)
              const proposedBinding = { serverId, workspaceRoot, rootIdentity }
              if (!isCurrent() || !await bind({ ...identity, ...proposedBinding })) {
                throw new Error('external_file_cancelled')
              }
              binding = proposedBinding
              setNotice({ name, dismiss: cancelRead })
              file = await readExternalFile(commands.executeCommand, request, located, isCurrent)
              if (/\.html?$/i.test(request.path)) {
                readMedia = async (source, signal, reserve) => {
                  const ref = htmlMediaReference(source)
                  const format = ref && workspaceExternalFileFormat(ref.relative)
                  if (!ref || !format) throw new Error('external_file_unavailable')
                  const relative = located.location.relative.replace(/[^\\/]+$/, '') + ref.relative
                  const media = await readExternalFile(commands.executeCommand, request,
                    { location: { ...located.location, relative },
                      format: { extension: format.extension, kind: 'binary', preview: 'document', mimeType: ref.mimeType } },
                    () => isCurrent() && !signal.aborted)
                  if (media.kind !== 'document') throw new Error('external_file_unavailable')
                  reserve(media.size)
                  return media.file
                }
              }
              if (!isCurrent() || !await bind({ ...identity, ...binding }) || !isCurrent()) {
                throw new Error('external_file_cancelled')
              }
            } else {
              throw new Error('external_file_not_local')
            }
            setNotice(null)
            waitForClose = new Promise<void>(resolve => {
              closeCurrent = resolve
            })
            status = await new Promise<DesktopFileOpenStatus>(settle => {
              const close = closeCurrent
              const dismiss = () => {
                settle('cancelled')
                readCancelled = true
                releaseView?.()
                close?.()
                if (isLive()) setPreview(null)
              }
              closeCurrent = dismiss
              setPreview({
                ...identity,
                file,
                readMedia,
                save,
                settle: outcome => settle(isCurrent() ? outcome : 'cancelled'),
                dismiss,
                onDocumentSettled: ready => settle(isCurrent() ? (ready ? 'opened' : 'rejected') : 'cancelled'),
              })
            })
            if (status === 'cancelled') closeCurrent?.()
          } catch (error) {
            releaseView?.()
            if (!isLive()) return
            setNotice(null)
            if (readCancelled || String(error).includes('external_file_cancelled')) {
              status = 'cancelled'
            } else {
              const message = describeFailure(error)
              if (onError) onError(message)
              else {
                waitForClose = new Promise<void>(resolve => {
                  const dismiss = () => {
                    if (isLive()) setNotice(null)
                    resolve()
                  }
                  closeCurrent = dismiss
                  setNotice({ name, dismiss, error: message })
                })
              }
            }
          }

          if (!isLive()) return
          ack = { id: request.id, deliveryId: request.deliveryId, status, ...binding }
        }
      } catch {
        if (isLive()) {
          if (retry) clearTimeout(retry)
          // Retrying a receipt or taking the current FIFO head is side-effect free.
          retry = setTimeout(() => { void drain() }, 500)
        }
      } finally {
        draining = false
        if (again && isLive()) void drain()
      }
    }
    const unlisten = host.onFileOpen(() => { void drain() })
    const unlistenAccounts = listenAccountContextChanges(targetId => {
      if (currentTarget === targetId) closeCurrent?.()
    })
    void Promise.resolve().then(() => {
      if (!isLive()) return
      setPreview(null)
      setNotice(null)
      void drain()
    })
    return () => {
      live = false
      if (retry) clearTimeout(retry)
      closeCurrent?.()
      unlisten()
      unlistenAccounts()
    }
  }, [commands, onError])

  if (!preview && !notice) return null
  const dialog = preview ? <FilePreviewDialog key={preview.deliveryId} preview={preview} /> : notice && (
    <ModalDialog
      title={notice.name}
      testId={notice.error ? 'external-file-open-error' : 'external-file-loading'}
      onClose={notice.dismiss}
      closeLabel={t('workbench.external_file_close')}
    >
      {notice.error ? (
        <p role="alert" className="py-2 text-sm text-destructive">{notice.error}</p>
      ) : (
        <p role="status" className="py-2 text-sm text-text-secondary">{t('workbench.workspace_file_preview_loading')}</p>
      )}
    </ModalDialog>
  )
  return commands ? dialog : <div data-kcoder-startup-ready="true">{dialog}</div>
}

function FilePreviewDialog({ preview }: { preview: ActivePreview }) {
  const { t } = useTranslation('common')
  const { file, dismiss, settle, onDocumentSettled, acknowledged, save } = preview
  const [source, setSource] = useState(false)
  const [editing, setEditing] = useState(false)
  const [confirmClose, setConfirmClose] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [savedContent, setSavedContent] = useState(file.kind === 'document' ? '' : file.content)
  const html = file.kind === 'source' && /\.html?$/i.test(file.name)
  const rendered = html || file.kind === 'markdown' || (file.kind === 'source' && hasRenderedExternalTextPreview(file.name))
  const browserDocument = useMemo(() => ({
    title: file.name, content: savedContent, status: 'ready' as const, readMedia: preview.readMedia,
  }), [file.name, savedContent, preview.readMedia])
  const [outlet, setOutlet] = useState<HTMLDivElement | null>(null)
  const attached = useRef<HTMLDivElement | null>(null)
  const [draftContent, setDraftContent] = useState(savedContent)
  const [saveBlocked, setSaveBlocked] = useState(false)
  const edit = useRef({ active: false, saving: false, blocked: false, saved: savedContent, draft: draftContent })
  const dirty = editing && draftContent !== savedContent
  const saveDisabled = !acknowledged || !dirty || saving || saveBlocked

  useEffect(() => {
    const state = edit.current
    state.active = true
    return () => { state.active = false }
  }, [])
  useEffect(() => {
    if (file.kind !== 'document') settle('opened')
  }, [file, settle])
  useEffect(() => {
    if (!dirty && !saving) return
    const preserveDraft = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', preserveDraft)
    return () => window.removeEventListener('beforeunload', preserveDraft)
  }, [dirty, saving])

  const updateDraft = (content: string) => {
    edit.current.draft = content
    setDraftContent(content)
    if (!edit.current.blocked) setFailure(null)
  }

  const saveDraft = async (closeAfter = false) => {
    const state = edit.current
    const content = state.draft
    if (!save || !acknowledged || !state.active || state.saving || state.blocked || content === state.saved) return
    if (content.length > WORKSPACE_EXTERNAL_FILE_TEXT_MAX_BYTES ||
        new TextEncoder().encode(content).byteLength > WORKSPACE_EXTERNAL_FILE_TEXT_MAX_BYTES) {
      setFailure(t('workbench.external_file_too_large'))
      return
    }
    state.saving = true
    setSaving(true)
    setFailure(null)
    try {
      await save(content)
      if (!state.active) return
      state.saved = content
      setSavedContent(content)
      if (closeAfter && state.draft === content) dismiss()
    } catch (error) {
      if (!state.active) return
      const code = String(error).match(/external_file_([a-z0-9_]+)/)?.[1] ?? ''
      const failure = saveFailures.get(code)
      if (!failure?.canRetry) {
        state.blocked = true
        setSaveBlocked(true)
      }
      setFailure(t(failure?.message ?? 'workbench.external_file_save_unknown'))
    } finally {
      state.saving = false
      if (state.active) setSaving(false)
    }
  }

  const requestClose = () => {
    const state = edit.current
    if (state.saving) return
    if (state.draft !== state.saved) setConfirmClose(true)
    else dismiss()
  }

  const onDetach = useEffectEvent(requestClose)
  useLayoutEffect(() => {
    let live = true
    const release = offerExternalFileDock({
      title: file.name,
      view: html ? 'browser' : 'files',
      attach: element => {
        if (!live) return
        attached.current = element
        if (element) setOutlet(element)
        else queueMicrotask(() => {
          // A StrictMode ref handoff is not a user closing the preview.
          if (!live || attached.current) return
          setOutlet(null)
          onDetach()
        })
      },
    })
    return () => {
      live = false
      release()
    }
  }, [file.name, html])

  const content = <>
      <div className="flex flex-wrap items-center gap-2 py-2 text-xs text-text-secondary">
        <p className="min-w-0 flex-1 truncate" title={file.path}>{file.path}</p>
        {!editing && <span>{t('workbench.external_file_read_only')}</span>}
        <PreviewSaveAs name={file.name} disabled={saving}
          content={file.kind === 'document' ? file.file : editing ? draftContent : savedContent} />
        {rendered && !editing && (
          <Button size="sm" variant="outline" onClick={() => setSource(value => !value)}>
            {t(source ? 'workbench.external_file_render' : 'workbench.external_file_source')}
          </Button>
        )}
        {save && (editing ? (
          <>
            {rendered && <Button size="sm" variant="outline" disabled={dirty || saving} onClick={() => {
              setSource(false)
              setEditing(false)
            }}>{t('workbench.external_file_render')}</Button>}
            <Button size="sm" disabled={saveDisabled} onClick={() => { void saveDraft() }}>
              {t('workbench.workspace_file_save')}
            </Button>
          </>
        ) : (
          <Button size="sm" variant="outline" disabled={!acknowledged} onClick={() => setEditing(true)}>
            {t('workbench.workspace_file_edit')}
          </Button>
        ))}
        {outlet && <Button size="sm" variant="ghost" disabled={saving}
          aria-label={t('workbench.external_file_close')} onClick={requestClose}>
          <X aria-hidden="true" className="size-4" />
        </Button>}
      </div>
      {failure && <p role="alert" className="pb-2 text-sm text-destructive">{failure}</p>}
      {file.kind === 'document' ? (
        <ExternalDocumentFrame file={file} onSettled={onDocumentSettled} />
      ) : editing ? (
        <div className="flex min-h-0 flex-1 overflow-hidden rounded-md border border-border bg-surface">
          <WorkspaceTextFileEditor path={file.path} value={draftContent} onChange={updateDraft} onSave={() => { void saveDraft() }} />
        </div>
      ) : html && !source ? (
        <WorkspaceBrowserDocument document={browserDocument} hideHeader />
      ) : file.kind === 'source' ? (
        <Suspense fallback={<div role="status">{t('workbench.workspace_file_preview_loading')}</div>}>
          <ExternalTextPreview file={file} content={savedContent} sourceOnly={source} />
        </Suspense>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto rounded-md border border-border bg-surface p-4">
          {file.kind === 'markdown' && !source ? (
            <article className="prose max-w-none break-words dark:prose-invert">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                skipHtml
                urlTransform={() => ''}
                components={{
                  a: ({ children }) => <span>{children}</span>,
                  img: ({ alt }) => alt ? <span>{alt}</span> : null,
                }}
              >{savedContent}</ReactMarkdown>
            </article>
          ) : (
            <pre className="whitespace-pre-wrap break-words font-mono text-code">{savedContent}</pre>
          )}
        </div>
      )}
  </>
  return <>
    {outlet ? createPortal(
      <section data-testid="external-file-preview" className="flex min-h-0 min-w-0 flex-1 flex-col px-3 pb-3">
        {content}
      </section>, outlet
    ) : (
      <ModalDialog
        title={file.name}
        closeLabel={t('workbench.external_file_close')}
        testId="external-file-preview"
        wide
        pending={saving}
        hidden={confirmClose}
        onClose={requestClose}
        className="h-[min(76dvh,56rem)]"
      >{content}</ModalDialog>
    )}
    {confirmClose && (
      <ModalDialog
        title={t('workbench.workspace_file_unsaved_title')}
        testId="external-file-unsaved-dialog"
        pending={saving}
        onClose={() => setConfirmClose(false)}
        closeLabel={t('workbench.cancel')}
      >
        <p className="py-2 text-sm text-text-secondary">{t('workbench.workspace_file_unsaved_description')}</p>
        {failure && <p role="alert" className="pb-2 text-sm text-destructive">{failure}</p>}
        <div className="mt-2 flex justify-end gap-2">
          <Button variant="outline" disabled={saving} onClick={() => setConfirmClose(false)}>{t('workbench.cancel')}</Button>
          <Button variant="destructive" disabled={saving} onClick={dismiss}>{t('workbench.workspace_file_discard')}</Button>
          <Button disabled={saveDisabled} onClick={() => { void saveDraft(true) }}>{t('workbench.workspace_file_save')}</Button>
        </div>
      </ModalDialog>
    )}
  </>
}
