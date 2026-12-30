import { prepareUploadInline } from './prepareUploadCore'
import type { UploadKind } from './ExperienceOutboxStore'

const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<{id: number; kind: UploadKind; input: unknown}>) => void
  postMessage: (value: unknown, transfer?: Transferable[]) => void
}
scope.onmessage = event => {
  try {
    const payload = prepareUploadInline(event.data.kind, event.data.input)
    scope.postMessage({ id: event.data.id, payload }, [payload.bytes])
  } catch { scope.postMessage({ id: event.data.id, error: true }) }
}
