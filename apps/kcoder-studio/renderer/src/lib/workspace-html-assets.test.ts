import { expect, it, vi } from 'vitest'
import { workspaceMediaReader } from './workspace-html-media'

const signal = new AbortController().signal
const script = (source: string) => '<script src="' + source + '"></script>'

it('never requests a path outside an explicit same-directory script or stylesheet declaration', async () => {
  const read = vi.fn()
  const prepare = workspaceMediaReader(read, 'owned', '/project/index.html', '/project')!.prepareAssets!
  const invalid = ['../a.js', '%2e%2e/a.js', 'a%2fb.js', 'a%5cb.js', 'assets/a.js', 'assets\\a.js',
    '/a.js', 'D:\\a.js', 'file:///a.js', '//host/app.js', 'https://host/app.js', '\\\\?\\C:\\a.js',
    'a.js:hidden.js', 'con.js', 'LPT¹.js', 'CONOUT$.js', '.hidden.js', 'a%00.js', '%xx.js',
    'a.json', 'a.png', 'a.css', 'data:text/javascript,a.js']
  const html = invalid.map(script).join('') + '<link rel="stylesheet" href="a.js">' +
    '<link rel="preload" href="base.css"><script>import("./dynamic.js")</script>' +
    '<!--' + script('comment.js') + '--><template>' + script('template.js') + '</template>'
  expect((await prepare(html, signal, true)).unavailable).toBe(true)
  await prepare('<base href="https://example.invalid/">' + script('a.js'), signal, true)
  for (const path of ['//host/share/index.html', '/other/index.html']) {
    const outside = workspaceMediaReader(read, 'owned', path, '/project')!
    expect((await outside.prepareAssets!(script('a.js'), signal, true)).unavailable).toBe(true)
  }
  expect(read).not.toHaveBeenCalled()
})

it('shares reads, preserves script order and prevents closing tags in source text from injecting HTML', async () => {
  const read = vi.fn(async (_id: string, path: string) => {
    const text = path.endsWith('.css') ? 'p::before{content:"</STYLE><img>"}' : 'const html="</ScRiPt><img>";'
    return { name: path.split('/').at(-1)!, path, size: text.length, offset: 0, contentBase64: btoa(text), eof: true }
  })
  const prepare = workspaceMediaReader(read, 'owned', '/project/index.html', '/project')!.prepareAssets!
  const html = '<link rel="stylesheet" href="base.css" media="print">' + script('app.js') +
    '<script>play()</script>' + script('./app.js?cache=2') + '<script type="module" src="module.mjs"></script>'
  const result = await prepare(html, signal, true)
  expect(result.unavailable).toBe(false)
  expect(read).toHaveBeenCalledTimes(3)
  const page = new DOMParser().parseFromString(result.content, 'text/html')
  expect(page.querySelector('img,script[src],link')).toBeNull()
  expect(page.querySelector('style')?.media).toBe('print')
  expect(page.querySelector('style')?.textContent).toContain('content:')
  const scripts = [...page.querySelectorAll('script')]
  expect(scripts).toHaveLength(4)
  expect(scripts[0].textContent).toContain('const html=')
  expect(scripts[1].textContent).toBe('play()')
  expect(scripts[2].textContent).toBe(scripts[0].textContent)
  expect(scripts[3].type).toBe('module')
})

it('discards non-text, oversized and redirected files and rejects a stale chunk revision', async () => {
  for (const override of [{ contentBase64: 'AP8=' }, { contentBase64: 'YQA=' }, { size: 32 * 1024 * 1024 },
    { resolvedPath: '/other/app.js' }, { revision: undefined }, { revision: 'changed', offset: 1 }]) {
    const read = vi.fn(async (_id: string, path: string, offset: number) => ({
      path, name: 'app.js', offset, size: 2, revision: 'r1', contentBase64: btoa('a'), eof: !!offset,
      ...('contentBase64' in override ? { eof: true } : {}),
      ...('offset' in override && !offset ? {} : override),
    }))
    const prepare = workspaceMediaReader(read, 'owned', '/p/index.html')!.prepareAssets!
    const result = await prepare(script('app.js'), signal, true)
    expect(result.unavailable).toBe(true)
    expect(result.content).not.toContain('<script')
    expect(read).toHaveBeenCalledTimes('offset' in override ? 2 : 1)
  }
})

it('limits sibling reads and stops after cancellation without starting the next request', async () => {
  const read = vi.fn(async (_id: string, path: string) => ({
    path, name: path.split('/').at(-1)!, offset: 0, size: 1, contentBase64: btoa('1'), eof: true,
  }))
  const prepare = workspaceMediaReader(read, 'owned', '/p/index.html')!.prepareAssets!
  const html = Array.from({ length: 40 }, (_, i) => script(i + '.js')).join('')
  expect((await prepare(html, signal, true)).unavailable).toBe(true)
  expect(read).toHaveBeenCalledTimes(32)
  const controller = new AbortController()
  const pending = prepare(html, controller.signal, true)
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(read).toHaveBeenCalledTimes(33)
})
