import type { FileViewerProps } from '@file-viewer/react'

type ViewerOptions = NonNullable<FileViewerProps['options']>
type RendererPlugin = Extract<NonNullable<ViewerOptions['renderers']>, { definitions?: unknown }>
type Renderer = NonNullable<RendererPlugin['definitions']>[number]
type RendererLoader = NonNullable<Renderer['load']>
type RendererSession = Awaited<ReturnType<RendererLoader>>

// The office preset reads CSV bytes as single-byte text unless it sees a BOM.
// Add it to the renderer's input only. The viewer keeps the original download.
function csvPreviewBuffer(buffer: ArrayBuffer): ArrayBuffer {
  const bytes = new Uint8Array(buffer)
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return buffer
  if (bytes.includes(0) || !bytes.some(byte => byte >= 0x80)) return buffer
  const decoder = new TextDecoder('utf-8', { fatal: true })
  try {
    // Validate in bounded chunks so large sheets do not need a second full string.
    const step = 64 * 1024
    for (let start = 0; start < bytes.length; start += step) {
      decoder.decode(bytes.subarray(start, start + step), { stream: true })
    }
    decoder.decode()
  } catch {
    return buffer
  }
  const preview = new Uint8Array(bytes.length + 3)
  preview.set([0xef, 0xbb, 0xbf])
  preview.set(bytes, 3)
  return preview.buffer
}

function protectSession(session: RendererSession): RendererSession {
  if (!session.destroy) return session
  const destroy = session.destroy.bind(session)
  let disposal: Promise<void> | undefined
  return {
    ...session,
    getAvailability: session.getAvailability?.bind(session),
    destroy() {
      // The core can encounter the same session through replacement, stale
      // completion and unmount. Do not repeat a partially successful disposal.
      return (disposal ??= Promise.resolve()
        .then(destroy)
        .catch(() => {
          // Exceptions can contain document data or URLs. Keep diagnostics
          // static while allowing the core to clear its source and observers.
          console.warn('Workspace document renderer cleanup failed')
        }))
    },
  }
}

/** Guard sessions before installation, using an instance-owned registry. */
export function workspaceViewerOptions(options: FileViewerProps['options']): ViewerOptions {
  return {
    ...options,
    rendererMode: 'replace',
    // Preserve the original extend-mode auto presets. Explicit replace-mode
    // callers retain their original default (false) or configured setting.
    autoRenderers: options?.autoRenderers ?? options?.rendererMode !== 'replace',
    renderers: [
      options?.renderers ?? [],
      {
        id: 'kcoder-workspace-session-disposal',
        install({ registry }) {
          // replace creates a private registry; register clones each definition.
          // Never mutate a preset, shared definition or opaque/frozen session.
          for (const renderer of registry.list()) {
            const load = renderer.load
            if (!load) continue
            registry.register({
              ...renderer,
              async load(context) {
                const { source } = context
                const buffer =
                  source.extension === 'csv' && source.buffer
                    ? csvPreviewBuffer(source.buffer)
                    : source.buffer
                return protectSession(
                  await load.call(
                    renderer,
                    buffer === source.buffer
                      ? context
                      : { ...context, source: { ...source, buffer } }
                  )
                )
              },
            })
          }
        },
      },
    ],
  }
}
