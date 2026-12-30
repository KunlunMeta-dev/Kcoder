import type { UploadKind } from './ExperienceOutboxStore.ts'
import { prepareUploadInline, type PreparedUpload } from './prepareUploadCore.ts'

/** Large redaction/serialization work runs outside the renderer event loop. */
export class UploadPreparer {
  private worker: Worker | undefined
  private sequence = 0
  private pending = new Map<number, {resolve: (value: PreparedUpload) => void; reject: (error: Error) => void; dispose: () => void}>()

  async prepare(kind: UploadKind, input: unknown, signal?: AbortSignal): Promise<PreparedUpload> {
    signal?.throwIfAborted()
    if (typeof Worker === 'undefined') return prepareUploadInline(kind, input)
    if (!this.worker) {
      this.worker = new Worker(new URL('./uploadPreparation.worker.ts', import.meta.url), { type: 'module' })
      this.worker.onmessage = event => {
        const callback = this.pending.get(event.data.id)
        if (!callback) return
        this.pending.delete(event.data.id); callback.dispose()
        if (event.data.error) callback.reject(new Error('UPLOAD_PREPARATION_FAILED'))
        else callback.resolve(event.data.payload as PreparedUpload)
      }
      this.worker.onerror = () => this.close()
    }
    const worker = this.worker, id = ++this.sequence
    return new Promise((resolve, reject) => {
      const abort = () => { this.pending.delete(id); reject(new DOMException('Aborted', 'AbortError')) }
      const dispose = () => signal?.removeEventListener('abort', abort)
      signal?.addEventListener('abort', abort, { once: true })
      this.pending.set(id, { resolve, reject, dispose })
      try { worker.postMessage({ id, kind, input }) }
      catch { this.pending.delete(id); dispose(); reject(new Error('UPLOAD_PREPARATION_FAILED')) }
    })
  }

  close() {
    this.worker?.terminate(); this.worker = undefined
    for (const item of this.pending.values()) { item.dispose(); item.reject(new DOMException('Aborted', 'AbortError')) }
    this.pending.clear()
  }
}
