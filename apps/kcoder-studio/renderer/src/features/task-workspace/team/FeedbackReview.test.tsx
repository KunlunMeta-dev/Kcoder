import { afterEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { taskWorkspaceResources } from '../locales'
import { FeedbackReview } from './FeedbackReview'
import type { Link } from './feedbackEvidence'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const source = {
  graph: { graphId: 'review', state: 'waiting_review', graphRevision: 3 },
  view: {
    current: true,
    head: 'original',
    challenge: 'review-token',
    record: {
      assignment: {
        reviewer: 'reviewer-2',
        base: 'original',
        spec: { issue: 'test', sources: ['1', '2'], path: 'src/test.ts', line: 1, grade: 'P1' },
      },
    },
  },
} as unknown as Link
const openReview = async () => {
  const t = createInstance()
  await t.init({ lng: 'en', resources: { en: { taskWorkspace: taskWorkspaceResources.en } } })
  const submit = vi.fn()
  render(
    <I18nextProvider i18n={t}>
      <FeedbackReview
        link={source}
        outputs={[
          { nodeId: 'implement', attemptId: 'v1', text: 'one' },
          { nodeId: 'review', attemptId: 'v2', text: 'two' },
        ]}
        disabled={false}
        submit={submit}
      />
    </I18nextProvider>
  )
  return submit
}

test('the verdict uses the shared popup and only changes on selection', async () => {
  const submit = await openReview()
  const control = screen.getByRole('combobox') as HTMLSelectElement
  fireEvent.keyDown(control, { key: 'ArrowDown' })
  const menu = screen.getByRole('listbox')
  expect(menu.hasAttribute('data-settings-select-popup')).toBe(true)
  expect(control.getAttribute('aria-controls')).toBe(menu.id)
  fireEvent.keyDown(document.activeElement!, { key: 'End' })
  expect(document.activeElement?.getAttribute('data-value')).toBe('return')
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  expect(document.activeElement).toBe(control)
  expect(screen.queryByRole('listbox')).toBeNull()
  expect(control.value).toBe('approve')
  fireEvent.mouseDown(control)
  fireEvent.click(screen.getByRole('listbox').querySelector('[data-value="return"]')!)
  expect(control.value).toBe('return')
  expect(control.getAttribute('aria-expanded')).toBe('false')
  expect(submit).not.toHaveBeenCalled()
})

test.each(['completed', 'cancelled', 'interrupted'] as const)(
  'Electron keeps the exact signed bytes available until download is %s',
  async status => {
    const revoke = vi.fn()
    const create = vi.fn<(blob: Blob) => string>(() => 'blob:http://127.0.0.1:1111/opaque')
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = create
        static revokeObjectURL = revoke
      }
    )
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    let settle!: (v: unknown) => void
    const download = vi.fn(
      () =>
        new Promise(resolve => {
          settle = resolve
        })
    )
    vi.stubGlobal('kcoderDesktopHost', { download })
    const submit = await openReview()
    const save = screen.getByRole('button', { name: 'Download review file' }) as HTMLButtonElement
    const select = screen.getByRole('combobox') as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'return' } })
    fireEvent.click(save)
    fireEvent.click(save)
    expect(download).toHaveBeenCalledTimes(1)
    expect(download).toHaveBeenCalledWith({
      url: 'blob:http://127.0.0.1:1111/opaque',
      filename: 'kcoder-review-return.txt',
    })
    expect(save.disabled).toBe(true)
    expect(select.disabled).toBe(true)
    expect((screen.getByTestId('feedback-signature-file') as HTMLInputElement).disabled).toBe(true)
    expect(click).not.toHaveBeenCalled()
    expect(revoke).not.toHaveBeenCalled()
    const raw = await new Promise(resolve => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result)
      reader.readAsText(create.mock.calls[0][0])
    })
    expect(raw).toBe('review-token\nreturn')
    await act(async () => {
      settle({ status, filename: 'kcoder-review-return.txt' })
    })
    await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:http://127.0.0.1:1111/opaque'))
    expect(save.disabled).toBe(false)
    expect(select.value).toBe('return')
    expect(screen.queryByText(/Could not save the review file/) !== null).toBe(
      status === 'interrupted'
    )
    expect(submit).not.toHaveBeenCalled()
  }
)
