import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import '@/i18n'
import { ExternalTextPreview } from './ExternalTextPreview'
import { hasRenderedExternalTextPreview, type ExternalFilePreview } from './externalFileOpen'

const observeCodeView = vi.hoisted(() => vi.fn())

vi.mock('@pierre/diffs/react', () => ({
  CodeView: (props: { items: { file: { contents: string } }[] }) => {
    observeCodeView(props)
    return <pre>{props.items[0].file.contents}</pre>
  },
}))

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
  observeCodeView.mockClear()
})

afterEach(() => vi.unstubAllGlobals())

function file(name: string, content: string): Exclude<ExternalFilePreview, { kind: 'document' }> {
  return { kind: 'source', name, path: `C:\\owned\\${name}`, content }
}

test('classifies the rich text previews independently of documents and other source files', () => {
  for (const name of ['art.SVG', 'streams.m3u8', 'notebook.ipynb']) {
    expect(hasRenderedExternalTextPreview(name)).toBe(true)
  }
  for (const name of ['notes.txt', 'site.html', 'readme.md', 'sheet.xlsx', 'README']) {
    expect(hasRenderedExternalTextPreview(name)).toBe(false)
  }
})

test('uses the workspace code viewer for source without offering conversation comments', () => {
  const content = "const value = '只读';"
  render(<ExternalTextPreview file={file('example.ts', '')} content={content} />)
  expect(screen.getByTestId('workspace-file-preview')).toHaveTextContent(content)
  expect(observeCodeView.mock.lastCall?.[0]).toMatchObject({
    options: { enableLineSelection: false },
    onSelectedLinesChange: undefined,
  })
  expect(screen.queryByTestId('workspace-file-comment-input')).not.toBeInTheDocument()
})

test('shows SVG as an isolated image and falls back to source on image decode failure', () => {
  const content = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="12" height="8"/></svg>'
  const { container } = render(<ExternalTextPreview file={file('image.svg', content)} content={content} />)
  const image = screen.getByRole('img', { name: 'image.svg' })
  expect(image).toHaveAttribute('src', `data:image/svg+xml,${encodeURIComponent(content)}`)
  expect(image).toHaveAttribute('referrerpolicy', 'no-referrer')
  expect(container.querySelector('svg, object, iframe')).toBeNull()
  fireEvent.error(image)
  expect(screen.getByTestId('workspace-file-preview')).toHaveTextContent(content)
})

test('source selection never constructs a rendered HTML frame or SVG image', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>'
  const html = '<h1>Source only</h1>'
  const view = render(<ExternalTextPreview file={file('image.svg', svg)} content={svg} sourceOnly />)
  expect(screen.queryByRole('img')).not.toBeInTheDocument()
  expect(screen.getByTestId('workspace-file-preview')).toHaveTextContent(svg)
  view.rerender(<ExternalTextPreview file={file('page.html', html)} content={html} sourceOnly />)
  expect(view.container.querySelector('iframe, h1')).toBeNull()
  expect(screen.getByTestId('workspace-file-preview')).toHaveTextContent(html)
})

test('shows playlist entries as text with no clickable or playable network resource', () => {
  const content = '#EXTM3U\r\n#EXTINF:6.5,Intro\r\nhttps://example.invalid/intro.ts\r\n#EXT-X-STREAM-INF:BANDWIDTH=128000\r\nsource.m3u8\r\n'
  const { container } = render(<ExternalTextPreview file={file('clip.m3u8', content)} content={content} />)
  expect(screen.getByRole('list', { name: 'clip.m3u8' })).toBeVisible()
  expect(screen.getAllByRole('listitem')).toHaveLength(2)
  expect(screen.getByText('Intro')).toBeVisible()
  expect(screen.getByText('6.5 s')).toBeVisible()
  expect(screen.getByText('https://example.invalid/intro.ts')).toBeVisible()
  expect(screen.getByText('source.m3u8')).toBeVisible()
  expect(container.querySelector('a, video, audio, source')).toBeNull()
})

test('renders only notebook cell source and safe textual outputs', () => {
  const content = JSON.stringify({ nbformat: 4, cells: [
    { cell_type: 'markdown', source: '# Example notebook' },
    { cell_type: 'code', source: ['value = 6 * 7\n', 'print(value)'], outputs: [
      { output_type: 'stream', text: ['42\n'] },
      { output_type: 'display_data', data: { 'text/plain': 'Rich plain alternative', 'text/html': '<iframe>Hidden</iframe>' } },
      { output_type: 'error', ename: 'ValueError', evalue: 'sample' },
    ] },
  ] })
  const { container } = render(<ExternalTextPreview file={file('lesson.ipynb', content)} content={content} />)
  expect(screen.getByText('# Example notebook')).toBeVisible()
  expect(screen.getByText(/value = 6 \* 7/)).toBeVisible()
  expect(screen.getByText(/Rich plain alternative/)).toHaveTextContent('ValueError: sample')
  expect(container.querySelector('iframe, img, script')).toBeNull()
  expect(screen.queryByText(/Hidden/)).not.toBeInTheDocument()
})

test('invalid playlist and notebook content falls back to the workspace source viewer', () => {
  const invalid = 'Unstructured input'
  const view = render(<ExternalTextPreview file={file('broken.ipynb', invalid)} content={invalid} />)
  expect(screen.getByTestId('workspace-file-preview')).toHaveTextContent(invalid)
  view.rerender(<ExternalTextPreview file={file('broken.m3u8', invalid)} content={invalid} />)
  expect(screen.getByTestId('workspace-file-preview')).toHaveTextContent(invalid)
})
