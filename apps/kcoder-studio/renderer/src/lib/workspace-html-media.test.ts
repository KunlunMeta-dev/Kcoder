import { expect, it, vi } from 'vitest'
import { htmlMediaReference } from '../../../shared/workspaceFileFormats.mjs'
import { inlineStaticMedia, loadHtmlMedia, workspaceMediaReader } from './workspace-html-media'

it('recognizes browser image types without authorizing other file kinds or paths', () => {
  for (const [ext, mime] of Object.entries({ PNG: 'png', jpg: 'jpeg', jpeg: 'jpeg', gif: 'gif',
    webp: 'webp', avif: 'avif', bmp: 'bmp', ico: 'x-icon', svg: 'svg+xml' })) {
    expect(htmlMediaReference('图/A%201.' + ext + '?v=2')).toEqual({
      relative: '图/A 1.' + ext, mimeType: 'image/' + mime,
    })
  }
  for (const path of ['../a.png', '%2e%2e/p.png', 'C:\\p.jpg', '//host/a.webp', 'file:///p.png',
    'https://example.invalid/p.png', 'bad.png.html', '.private/p.png', 'a.png:secret.png']) {
    expect(htmlMediaReference(path)).toBeNull()
  }
})

it('resolves responsive images, posters and backgrounds once, keeping embedded images and skipping missing files', async () => {
  const html = '<style>body { background: url("assets/a%201.PNG") } .a {filter:url(#shadow)}</style>' +
    '<picture><source srcset="missing.webp 1x, p.webp 2x"><img src="./assets/a 1.PNG" srcset="p.webp 1x, big.png 2x"></picture>' +
    '<video poster="big.png"></video><span style="background-image:url(p.webp)"></span>' +
    '<img src="data:image/png;base64,AA=="><img srcset="data:image/png;base64,AA== 1x, big.png 2x">' +
    '<script>new Image().src="hidden.jpg"</script><img src="https://example.invalid/external.jpg">'
  const read = vi.fn(async (src: string, _signal: AbortSignal, reserve: (n: number) => void) => {
    if (src === 'missing.webp') throw new Error('missing')
    reserve(1)
    return new Blob(['x'], { type: htmlMediaReference(src)!.mimeType })
  })
  const result = await loadHtmlMedia(html, read, new AbortController().signal)
  expect(read).toHaveBeenCalledTimes(4)
  expect(result.unavailable).toBe(2)
  const template = document.createElement('template')
  template.innerHTML = html
  await inlineStaticMedia(template, result)
  const root = template.content
  expect(root.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,eA==')
  expect(root.querySelector('img')?.getAttribute('srcset')).toBe('data:image/webp;base64,eA== 1x, data:image/png;base64,eA== 2x')
  expect(root.querySelector('source')?.getAttribute('srcset')).toBe('data:image/webp;base64,eA== 2x')
  expect(root.querySelector('video')?.getAttribute('poster')).toBe('data:image/png;base64,eA==')
  expect(root.querySelector('style')?.textContent).toContain('data:image/png;base64,eA==')
  expect(root.querySelector('style')?.textContent).toContain('url(#shadow)')
  expect(root.querySelector('span')?.getAttribute('style')).toContain('data:image/webp;base64,eA==')
  expect(template.innerHTML).toContain('data:image/png;base64,AA== 1x, data:image/png;base64,eA== 2x')
  expect(template.innerHTML).not.toContain('external.jpg')
})

it('resolves only local media descendants, including URL escaped spaces and Windows separators', () => {
  expect(htmlMediaReference('./试听\\test%201.WAV?v=2#t=1')).toEqual({ relative: '试听/test 1.WAV', mimeType: 'audio/wav' })
  for (const path of ['../other.wav', '%2e%2e/a.mp4', 'file:///C:/a.wav', 'C:\\a.mp4', '/a.mp4',
    '\\\\host\\clip.wav', 'https://x.test/x.mp4', 'src%2Fa.mp4', 's%5Ca.mp4', 'secret.txt',
    'CON.mp4', 'x.wav:note.mp4', '.secrets/a.mp3', '%00.mp4', '%zz.wav', 'x/%2F/a.wav']) {
    expect(htmlMediaReference(path), path).toBeNull()
  }
})

it('bounds image reads across repeated CSS and image references and ignores CSS comments', async () => {
  const html = '<style>/* url(hidden.png) */ .a { background: url(0.png) }</style>' +
    '<img src="./0.png">'.repeat(500) +
    Array.from({ length: 130 }, (_, index) => '<img src="' + index + '.png">').join('')
  const read = vi.fn(async (_src: string, _signal: AbortSignal, reserve: (n: number) => void) => {
    reserve(1)
    return new Blob(['x'], { type: 'image/png' })
  })
  const result = await loadHtmlMedia(html, read, new AbortController().signal)
  expect(read).toHaveBeenCalledTimes(128)
  expect(result.files.get('./0.png')).toBe(result.files.get('0.png'))
  expect(result.files.has('hidden.png')).toBe(false)
  expect(result.unavailable).toBe(2)
})

it('shares one stable read across video and source references, skipping scripts and missing files', async () => {
  const path = 'C:/project/direct_mix/a 1.mp4'
  const read = vi.fn(async (_id: string, requested: string, offset: number) => {
    if (requested !== path) throw new Error('missing file')
    return { name: 'a 1.mp4', path, size: 5, offset, contentBase64: btoa(offset ? '34' : '012'),
      revision: 'r1', eof: !!offset }
  })
  const reader = workspaceMediaReader(read, 'owned', 'C:\\project\\direct_mix.html', 'C:/project')!
  const result = await loadHtmlMedia(
    '<video controls src="direct_mix/a%201.mp4"></video><video><source src="./direct_mix/a 1.mp4"></video>' +
    '<audio src="missing.wav"></audio><audio src="data:audio/wav;base64,AAAA"></audio>' +
    '<script>new Audio("script.wav")</script><img src="ignore.mp4">', reader, new AbortController().signal)
  expect(read.mock.calls).toContainEqual(['owned', path, 0, undefined, 'C:/project'])
  expect(read.mock.calls).toContainEqual(['owned', path, 3, 'r1', 'C:/project'])
  expect(read).toHaveBeenCalledTimes(3)
  expect(result.files.get('direct_mix/a%201.mp4')).toBe(result.files.get('./direct_mix/a 1.mp4'))
  expect(result.files.get('direct_mix/a%201.mp4')).toMatchObject({ size: 5, type: 'video/mp4' })
  expect(result.unavailable).toBe(1)
})

it('rejects changed revisions, redirects to other directories, and oversized or truncated files', async () => {
  for (const override of [{ revision: 'r2' }, { resolvedPath: '/elsewhere/a.mp3' }, { size: 33 * 1024 * 1024 },
    { offset: 0 }, { eof: false }, { modifiedAt: 'other' }]) {
    const reader = workspaceMediaReader(async (_id, path, offset) => ({
      path, name: 'a.mp3', size: 2, offset, revision: 'r1', contentBase64: btoa('a'), eof: !!offset,
      ...(offset ? override : {}),
    }), 'owned', '/work/index.html')!
    const result = await loadHtmlMedia('<audio controls src="a.mp3"></audio>', reader, new AbortController().signal)
    expect(result.files.size).toBe(0)
    expect(result.unavailable).toBe(1)
  }
})

it('enforces per-file and aggregate limits before fetching the rest and stops on close', async () => {
  const html = '<video src="a.mp4"></video><audio src="b.wav"></audio><video src="c.mp4"></video>'
  const read = vi.fn(async (_id: string, path: string, offset: number) => ({
    path, name: path.slice(6), size: 33 * 1024 * 1024, offset, contentBase64: btoa('a'), eof: false,
  }))
  const reader = workspaceMediaReader(read, 'owned', '/work/index.html')!
  expect((await loadHtmlMedia(html, reader, new AbortController().signal)).unavailable).toBe(3)
  expect(read).toHaveBeenCalledTimes(3)
  const combined = await loadHtmlMedia(html, async (_, __, reserve) => {
    reserve(30 * 1024 * 1024)
    return { size: 30 * 1024 * 1024 } as Blob
  }, new AbortController().signal)
  expect(combined.files.size).toBe(2)
  expect(combined.unavailable).toBe(1)
  const cancel = new AbortController()
  cancel.abort()
  await expect(loadHtmlMedia(html, reader, cancel.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(read).toHaveBeenCalledTimes(3)
})
