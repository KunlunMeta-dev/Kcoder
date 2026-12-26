import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ChevronRight, FileClock, RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import { captureAccountContextRevision, listenAccountContextChanges } from '@/kcoder/accountContextEvents'
import { runtimeThreadId } from '@/lib/runtime-thread-id'
import { workspaceRewindError } from '@/features/workbench/workspaceRewindError'
import type { createRuntimeWorkApi } from '@/api/runtimeWork'
import type { RuntimeRewindPreview, RuntimeRewindResult, RuntimeTaskAddress } from '@/types/api'

type Turn = RuntimeRewindPreview['turns'][number]
type Runtime = Pick<ReturnType<typeof createRuntimeWorkApi>, 'previewRuntimeRewind' | 'applyRuntimeRewind'>
export interface RewindDialogProps {
  address: RuntimeTaskAddress
  turn?: number
  runtime: Runtime
  blocked: boolean
  onClose: () => void
  onRefresh: () => void
}

function failureKey(error: unknown, applying: boolean) {
  const message = error instanceof Error ? error.message : ''
  if (/REWIND_UNAVAILABLE|threadRewindV1|method not found/i.test(message)) return 'unavailable'
  if (/REWIND_BUSY|turn is running|maintenance.*busy/i.test(message)) return 'busy'
  if (/preview is stale|REWIND_SOURCE_CHANGED/i.test(message)) return 'stale'
  if (/workspace file changed|checkpoint content changed|checkpoint directory changed/i.test(message)) return 'changed'
  if (/older checkpoint|unverified checkpoint/i.test(message)) return 'legacy'
  return applying ? 'unknown' : 'loadFailed'
}

export function RewindDialog({ address, turn, runtime, blocked, onClose, onRefresh }: RewindDialogProps) {
  const { t } = useTranslation('common')
  const [owner] = useState(() => ({ address, runtime, current: captureAccountContextRevision() }))
  const [pages, setPages] = useState<(number | undefined)[]>([undefined])
  const [preview, setPreview] = useState<RuntimeRewindPreview>()
  const [selected, setSelected] = useState<Turn>()
  const [result, setResult] = useState<RuntimeRewindResult>()
  const [failure, setFailure] = useState<{ key: string; error?: unknown }>()
  const [applying, setApplying] = useState(false)
  const submitted = useRef(false)
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => listenAccountContextChanges(device => {
    if (owner.address.deviceId === device) onClose()
  }), [owner, onClose])

  useEffect(() => {
    let current = true
    const beforeTurn = pages.at(-1)
    void owner.runtime.previewRuntimeRewind({
      address: owner.address, ...(turn ? { turn } : {}), ...(beforeTurn ? { beforeTurn } : {}),
    }).then(page => {
      if (!current || !owner.current(owner.address.deviceId)) return
      if (page.threadId !== runtimeThreadId(owner.address)) throw new Error('REWIND_SOURCE_CHANGED')
      const choice = turn ? page.turns.find(row => row.turn === turn) : undefined
      if (turn && !choice) {
        setFailure({ key: 'notFound' })
        return
      }
      setPreview(page)
      setSelected(choice)
    }).catch(error => {
      if (current) setFailure({ key: failureKey(error, false), error })
    })
    return () => { current = false }
  }, [owner, pages, turn])

  useEffect(() => {
    if (preview && !selected) list.current?.querySelector('button')?.focus()
  }, [preview, selected])

  const apply = async () => {
    if (!preview || !selected || submitted.current || blocked || !owner.current(address.deviceId)) return
    submitted.current = true
    setApplying(true)
    try {
      const receipt = await owner.runtime.applyRuntimeRewind({
        address: owner.address, previewId: preview.previewId, turn: selected.turn,
      })
      if (!owner.current(address.deviceId)) return
      if (receipt.threadId !== preview.threadId || receipt.turn !== selected.turn) throw new Error('REWIND_UNCONFIRMED')
      setResult(receipt)
    } catch (error) {
      setFailure({ key: failureKey(error, true), error })
    } finally {
      setApplying(false)
      if (owner.current(address.deviceId)) onRefresh()
    }
  }

  const changePage = (next: (number | undefined)[]) => {
    setPreview(undefined)
    setPages(next)
  }
  const rowSummary = (item: Turn) => t('workbench.rewind.files', {
    restore: item.restoreFiles, remove: item.deleteFiles,
  })

  return (
    <ModalDialog
      testId="rewind-dialog"
      title={t('workbench.rewind.title')}
      pending={applying}
      closeLabel={t('workbench.rewind.close')}
      onClose={onClose}
    >
      <div className="mt-4 flex flex-col gap-4 text-sm text-text-secondary">
        {failure ? (
          <p role="alert" className="break-words">{workspaceRewindError(failure.error) ??
            t(`workbench.rewind.${failure.key}`)}</p>
        ) : result ? (
          <p role={result.failedFiles > 0 ? 'alert' : 'status'}>
            {t(result.failedFiles > 0 ? 'workbench.rewind.partial' : 'workbench.rewind.completed', {
              turn: result.turn, messages: result.removedMessages, failed: result.failedFiles,
              restore: result.restoredFiles, remove: result.deletedFiles,
            })}
          </p>
        ) : selected ? (
          <>
            <div className="rounded-xl border border-border bg-surface p-3">
              <p className="mb-1 flex items-center gap-2 font-medium text-text-primary">
                <FileClock className="h-4 w-4" aria-hidden="true" />
                {t('workbench.rewind.before', { turn: selected.turn })}
              </p>
              <p className="break-words whitespace-pre-wrap">{selected.preview}</p>
            </div>
            <p>{t('workbench.rewind.consequence')}</p>
            <p className="font-medium text-text-primary">{rowSummary(selected)}</p>
            <p>{t('workbench.rewind.scope')}</p>
            {blocked && !applying && <p role="alert">{t('workbench.rewind.busy')}</p>}
          </>
        ) : !preview ? (
          <p role="status">{t('workbench.rewind.loading')}</p>
        ) : preview.turns.length === 0 ? (
          <p>{t('workbench.rewind.empty')}</p>
        ) : (
          <>
            <p>{t('workbench.rewind.pick')}</p>
            <div ref={list} className="max-h-[48dvh] overflow-y-auto rounded-xl border border-border">
              {preview.turns.map((item, index) => (
                <button
                  type="button"
                  key={item.turn}
                  data-testid={`rewind-turn-${item.turn}`}
                  className="flex w-full items-center gap-3 border-b border-border p-3 text-left last:border-0 hover:bg-surface focus-visible:bg-surface focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                  onClick={() => setSelected(item)}
                  onKeyDown={event => {
                    const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0
                    if (!step) return
                    event.preventDefault()
                    list.current?.querySelectorAll('button')[index + step]?.focus()
                  }}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-text-primary" title={item.preview}>{item.preview}</span>
                    <span className="mt-1 block text-xs text-text-muted">
                      {t('workbench.rewind.turn', { turn: item.turn })}
                      {item.restoreFiles + item.deleteFiles > 0 && ` · ${rowSummary(item)}`}
                    </span>
                  </span>
                  <ChevronRight className="h-4 w-4 shrink-0" aria-hidden="true" />
                </button>
              ))}
            </div>
          </>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {failure || result ? (
            <Button data-testid="rewind-done" onClick={onClose}>
              {t(result && !result.failedFiles ? 'workbench.rewind.continue' : 'workbench.rewind.close')}
            </Button>
          ) : selected ? (
            <>
              <Button variant="ghost" disabled={applying} onClick={() => turn ? onClose() : setSelected(undefined)}>
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                {t(turn ? 'workbench.rewind.cancel' : 'workbench.rewind.back')}
              </Button>
              <Button variant="destructive" disabled={blocked || applying} data-testid="rewind-confirm" onClick={() => void apply()}>
                <RotateCcw className="h-4 w-4" aria-hidden="true" />
                {t(applying ? 'workbench.rewind.applying' : 'workbench.rewind.confirm')}
              </Button>
            </>
          ) : (
            <>
              {preview && pages.length > 1 && (
                <Button variant="ghost" onClick={() => changePage(pages.slice(0, -1))}>{t('workbench.rewind.newer')}</Button>
              )}
              {preview?.nextBeforeTurn && (
                <Button variant="outline" data-testid="rewind-earlier" onClick={() => changePage([...pages, preview.nextBeforeTurn!])}>
                  {t('workbench.rewind.earlier')}
                </Button>
              )}
              <Button variant="ghost" onClick={onClose}>{t('workbench.rewind.cancel')}</Button>
            </>
          )}
        </div>
      </div>
    </ModalDialog>
  )
}
