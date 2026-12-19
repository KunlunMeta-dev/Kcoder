import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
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
