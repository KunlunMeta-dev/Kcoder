import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { workspaceMediaReader } from '@/lib/workspace-html-media'
import { WorkspaceBrowserDocument } from './WorkspaceBrowserDocument'

const title = 'Example HTML'
const content = '<h1>Preview content</h1><button onclick="self.example=1">Run</button><script>self.example=2</script><a href="https://example.invalid/">Link</a>'
const document = { title, status: 'ready' as const, content }
const previewFrame = () => screen.getByTestId<HTMLIFrameElement>('workspace-browser-document-frame')
const waitForNativeFrame = () => waitFor(() => {
  const frame = previewFrame()
  expect(frame).toHaveAttribute('src', '/widget-sandbox/workspace-preview-v1.html')
  return frame
})

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('shows a script-free static document without desktop isolation', () => {
  const shadow = '<div><template shadowrootmode="open"><a href="https://example.invalid/">Nested link</a></template></div>'
  render(<WorkspaceBrowserDocument document={{ ...document, content: content + shadow }} />)
  const frame = previewFrame()
  const source = frame.getAttribute('srcdoc')
  expect(frame).toHaveAttribute('sandbox', '')
  expect(source).toContain('<h1>Preview content</h1>')
  expect(source).not.toMatch(/<script|<template|onclick|href|example\.invalid/)
  expect(screen.getByRole('status')).toBeVisible()
})

it('sends source only after proof of native process separation and releases on close', async () => {
  const revoked = vi.fn().mockResolvedValue({ revoked: true })
  const listeners = vi.fn(() => vi.fn())
  const authorize = vi.fn().mockImplementation(({ previewId }) => Promise.resolve({ previewId, leaseId: 'owned-lease', processSeparated: true }))
  vi.stubGlobal('kcoderDesktopHost', { htmlPreview: { getCapabilities: vi.fn().mockResolvedValue({ isolatedHtml: true }), authorize,
    heartbeat: vi.fn().mockResolvedValue({ revoked: false }), revoke: revoked, onRevoked: listeners } })
  const view = render(<WorkspaceBrowserDocument document={document} />)
  const frame = await waitForNativeFrame()
  const send = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {})
  expect(send).not.toHaveBeenCalled()
  expect(frame).not.toHaveAttribute('srcdoc')
  await act(async () => fireEvent.load(frame))
  expect(authorize).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'init', html: content }), '*')
  const request = vi.mocked(send).mock.calls[0][0]
  expect(request.token).not.toBe(request.previewId)
  view.unmount()
  expect(revoked).toHaveBeenCalledWith({ leaseId: 'owned-lease' })
})

it('falls back when authorization fails and revokes a lease that arrives after close', async () => {
  const revoke = vi.fn().mockResolvedValue(undefined)
  let finish: ((lease: unknown) => void) | undefined
  const authorize = vi.fn().mockImplementationOnce(() => Promise.reject(new Error('Unavailable')))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  vi.stubGlobal('kcoderDesktopHost', { htmlPreview: { getCapabilities: vi.fn().mockResolvedValue({ isolatedHtml: true }), authorize,
    revoke, onRevoked: vi.fn(() => vi.fn()) } })
  const first = render(<WorkspaceBrowserDocument document={document} />)
  const firstFrame = await waitForNativeFrame()
  await act(async () => fireEvent.load(firstFrame))
  await waitFor(() => expect(previewFrame()).toHaveAttribute('srcdoc'))
  first.unmount()
  const second = render(<WorkspaceBrowserDocument document={document} />)
  const frame = await waitForNativeFrame()
  const send = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {})
  fireEvent.load(frame)
  const { previewId } = authorize.mock.calls[1][0]
  second.unmount()
  await act(async () => finish?.({ previewId, leaseId: 'late-lease', processSeparated: true }))
  expect(send).not.toHaveBeenCalled()
  expect(revoke).toHaveBeenCalledWith({ leaseId: 'late-lease' })
})

it('opens an interactive desktop document immediately without a second click',async()=>{
  const command=vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('kcoderDesktopHost',{workspaceBrowser:{command,subscribe:()=>()=>{}}})
  const view=render(<WorkspaceBrowserDocument document={document} />)
  await waitFor(()=>expect(command).toHaveBeenCalledWith(expect.objectContaining({action:'document',html:content})))
  expect(screen.queryByTestId('workspace-browser-document-frame')).toBeNull()
  view.rerender(<WorkspaceBrowserDocument document={document} />)
  expect(command.mock.calls.filter(([arg])=>arg.action==='document')).toHaveLength(1)
  view.unmount()
  expect(command).toHaveBeenCalledWith(expect.objectContaining({action:'dispose'}))
})

it('keeps body startup handlers and inline game scripts when embedding local images', async () => {
  const command = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('kcoderDesktopHost', { workspaceBrowser: { command, subscribe: () => () => {} } })
  const readMedia = vi.fn(async (_path, _signal, reserve) => {
    reserve(2)
    return new Blob(['ok'], {type:'image/png'})
  })
  const html = '<!doctype html><html><head><title>Test</title></head><body onload="game()"><img src="sprite.png"><canvas></canvas><script>function game(){window.gameStarted=true}</script></body></html>'
  render(<WorkspaceBrowserDocument document={{...document,content:html,readMedia}}/>)
  await waitFor(()=>expect(command).toHaveBeenCalledWith(expect.objectContaining({action:'document'})))
  const page = command.mock.calls.find(([c])=>c.action==='document')![0].html
  expect(page).toContain('<body onload="game()">')
  expect(page).toContain('data:image/png;base64,')
  expect(page).toContain('<script>function game()')
  expect(window).not.toHaveProperty('gameStarted')
})

it('prepares declared sibling CSS and deferred scripts for the isolated desktop, never the Studio page', async () => {
  const command = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('kcoderDesktopHost', { workspaceBrowser: { command, subscribe: () => () => {} } })
  const read = vi.fn(async (_id: string, path: string) => {
    const code = path.endsWith('.css') ? 'button{color:red}' : 'window.gameStarted=true'
    return { name: path.split('/').at(-1)!, path, size: code.length, offset: 0, contentBase64: btoa(code), eof: true }
  })
  const readMedia = workspaceMediaReader(read, 'owned', 'D:\\project\\index.html', 'D:/project')
  const html = '<head><link rel="stylesheet" href="./base.css"><script defer src="a%201.js?v=2"></script></head>' +
    '<body onload="play()"><button>Go</button></body>'
  render(<WorkspaceBrowserDocument document={{ ...document, content: html, readMedia }} />)
  await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({ action: 'document' })))
  expect(read.mock.calls).toEqual([
    ['owned', 'D:/project/base.css', 0, undefined, 'D:/project'],
    ['owned', 'D:/project/a 1.js', 0, undefined, 'D:/project'],
  ])
  const page = command.mock.calls.find(([c]) => c.action === 'document')![0].html
  expect(page).toContain('<style>button{color:red}</style>')
  expect(page).toContain('<body onload="play()"><button>Go</button><script>window.gameStarted=true</script>')
  expect(window).not.toHaveProperty('gameStarted')
})

it('loads only styles in the static fallback and keeps the sandbox script-free', async () => {
  const read = vi.fn(async (_id: string, path: string) => ({
    name: 'base.css', path, size: 3, offset: 0, contentBase64: btoa('p{}'), eof: true,
  }))
  const readMedia = workspaceMediaReader(read, 'owned', '/project/index.html', '/project')
  const html = '<link rel="stylesheet" href="base.css"><script src="game.js"></script><p onclick="play()">Go</p>'
  render(<WorkspaceBrowserDocument document={{ ...document, content: html, readMedia }} />)
  const frame = await screen.findByTestId('workspace-browser-document-frame')
  expect(read).toHaveBeenCalledTimes(1)
  expect(frame).toHaveAttribute('sandbox', '')
  expect(frame.getAttribute('srcdoc')).toContain('<style>p{}</style>')
  expect(frame.getAttribute('srcdoc')).not.toMatch(/<script|onclick|game\.js/)
})
