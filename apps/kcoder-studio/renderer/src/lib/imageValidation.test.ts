import { afterEach, expect, test, vi } from 'vitest'
import { imageSizeIssue, inspectImageFile } from './imageValidation'
vi.mock('@/i18n', () => ({
  default: { t: (key: string, values: unknown) => `${key} ${JSON.stringify(values)}` },
}))
afterEach(() => vi.unstubAllGlobals())
function browserImage(width: number, height: number) {
  const revoke = vi.fn()
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:owned', revokeObjectURL: revoke })
  vi.stubGlobal(
    'Image',
    class {
      naturalWidth = width
      naturalHeight = height
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(value: string) {
        if (value) queueMicrotask(() => this.onload?.())
      }
    }
  )
  return revoke
}
test('unconvertible large inputs keep the dimension error and release their preview', async () => {
  const revoke = browserImage(9000, 500)
  await expect(
    inspectImageFile(new File(['fixture'], 'large.png', { type: 'image/png' }))
  ).rejects.toThrow('9000')
  expect(revoke).toHaveBeenCalledWith('blob:owned')
})
test('small images are retained and normal desktop captures are accepted', async () => {
  const revoke = browserImage(16, 24)
  const preview = vi.fn()
  const result = inspectImageFile(new File(['fixture'], 'icon.png', { type: 'image/png' }), undefined, preview)
  expect(preview).toHaveBeenCalledExactlyOnceWith('blob:owned')
  expect(await result).toEqual({
    image_width: 16,
    image_height: 24,
    previewUrl: 'blob:owned',
  })
  expect(revoke).not.toHaveBeenCalled()
  expect(imageSizeIssue(16, 24)).toBe('small')
  expect(imageSizeIssue(3840, 2160)).toBeNull()
  expect(imageSizeIssue(8192, 8192)).toBe('large')
})
test('byte budget rejects oversized files before creating a browser image', async () => {
  const revoke = browserImage(100, 100)
  const file = new File(['fixture'], 'large.png', { type: 'image/png' })
  Object.defineProperty(file, 'size', { value: 51 * 1024 * 1024 })
  await expect(inspectImageFile(file)).rejects.toThrow('fileLarge')
  expect(revoke).not.toHaveBeenCalled()
})
test('non-images bypass image inspection', async () => {
  expect(await inspectImageFile(new File(['text'], 'note.txt', { type: 'text/plain' }))).toBeNull()
})

function mockRaster(animated = false) {
  const file = new File(['mock'], 'source.png', { type: 'image/png' })
  const bytes = new Uint8Array(32)
  bytes.set([137, 80, 78, 71])
  bytes.set([73, 72, 68, 82], 12)
  bytes.set(animated ? [97, 99, 84, 76] : [73, 68, 65, 84], 24)
  Object.defineProperty(file, 'slice', { value: () => ({ arrayBuffer: async () => bytes.buffer }) })
  return file
}

test('refuses animation and excessively large source dimensions without canvas conversion', async () => {
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
  try {
    browserImage(9000, 500)
    await expect(inspectImageFile(mockRaster(true))).rejects.toThrow('9000')
    browserImage(10000, 10000)
    await expect(inspectImageFile(mockRaster())).rejects.toThrow('67108864')
    expect(canvas).not.toHaveBeenCalled()
  } finally {
    canvas.mockRestore()
  }
})

test('cancelling during encoding discards the copy and frees the original URL', async () => {
  const revoke = browserImage(9000, 500)
  const controller = new AbortController()
  const ctx = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
  const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(done => {
    controller.abort()
    done(new Blob(['out'], {type: 'image/png'}))
  })
  try {
    await expect(inspectImageFile(mockRaster(), controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(encode).toHaveBeenCalledOnce()
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:owned')
  } finally {
    ctx.mockRestore()
    encode.mockRestore()
  }
})
