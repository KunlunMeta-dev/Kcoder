import { afterEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { notifyAccountContextChange } from '@/kcoder/accountContextEvents'
import type { TeamGraph, TeamReply } from '@/kcoder/gateway/runtime/teamWork'
import { taskWorkspaceResources } from '../locales'
import { KnowledgeLibrary, type LibraryAction } from './KnowledgeLibrary'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const graph: TeamGraph = {
  threadId: 'root',
  workId: 'root-work',
  graphId: 'graph',
  nodes: [],
  attempts: [],
  graphRevision: 3,
  state: 'completed',
  title: 'Library',
  resultId: 'result',
}
const excerpt = 'Verified original excerpt'
const evidence = 'Source evidence text'
const id = 'e'.repeat(64)
function result(granted: boolean, original = false, seconds = 60): TeamReply {
  const now = Math.floor(Date.now() / 1000)
  return {
    graph,
    library: {
      graphId: graph.graphId,
      graphRevision: graph.graphRevision,
      audience: 'personal',
      partial: false,
      ...(original ? { evidenceId: id } : {}),
      hits: granted
        ? [
            {
              citation: {
                id,
                graphId: graph.graphId,
                threadId: graph.threadId,
                workId: graph.workId,
                nodeId: 'api',
                resultId: 'result',
                author: 'account',
                sourceRevision: graph.graphRevision,
                spec: { topic: 'Topic', version: '1', days: 1, audience: 'personal' },
                attemptId: 'attempt',
                grantedAt: now - 86400 + seconds,
                expiresAt: now + seconds,
              },
              text: original ? evidence : excerpt,
              conflicting: false,
            },
          ]
        : [],
    },
  }
}

async function mount(perform: LibraryAction) {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { taskWorkspace: taskWorkspaceResources.en } } })
  const view = (current: boolean) => (
    <I18nextProvider i18n={i18n}>
      <KnowledgeLibrary
        graph={graph}
        active
        deviceId="library-device"
        isCurrent={() => current}
        perform={perform}
      />
    </I18nextProvider>
  )
  const mounted = render(view(true))
  await press('Search library')
  return () => mounted.rerender(view(false))
}
async function press(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }))
  })
}

test('displayed text disappears immediately when the verified account changes', async () => {
  const perform = vi.fn<LibraryAction>().mockResolvedValue(result(true))
  await mount(perform)
  expect(screen.getByText(excerpt)).toBeTruthy()
  act(() => notifyAccountContextChange('another-device'))
  expect(screen.getByText(excerpt)).toBeTruthy()
  act(() => notifyAccountContextChange('library-device'))
  expect(screen.queryByText(excerpt)).toBeNull()
  expect(perform).toHaveBeenCalledTimes(1)
})

test('a stale target cannot continue displaying a previously valid excerpt', async () => {
  const detach = await mount(async () => result(true))
  expect(screen.getByText(excerpt)).toBeTruthy()
  detach()
  expect(screen.queryByText(excerpt)).toBeNull()
})

test('a revocation confirmation cannot freeze previously authorized evidence', async () => {
  vi.useFakeTimers()
  const perform = vi
    .fn<LibraryAction>()
    .mockResolvedValueOnce(result(true))
    .mockResolvedValueOnce(result(true, true))
    .mockResolvedValueOnce(result(false, true))
  await mount(perform)
  await press('Inspect evidence')
  await press('Revoke reference')
  expect(screen.getByText(evidence)).toBeTruthy()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000)
  })
  expect(screen.queryByText(evidence)).toBeNull()
  expect(screen.queryByRole('button', { name: 'Confirm revocation' })).toBeNull()
  expect(perform.mock.calls.map(([method]) => method)).toEqual(Array(3).fill('team/library/read'))
})

test('expiry clears a card before the next poll and a late read cannot restore it', async () => {
  vi.useFakeTimers()
  let deliver!: (value: TeamReply) => void
  const later = new Promise<TeamReply>(resolve => {
    deliver = resolve
  })
  const perform = vi
    .fn<LibraryAction>()
    .mockResolvedValueOnce(result(true, false, 7))
    .mockReturnValueOnce(later)
  await mount(perform)
  expect(screen.getByText(excerpt)).toBeTruthy()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(7000)
  })
  expect(screen.queryByText(excerpt)).toBeNull()
  await act(async () => {
    deliver(result(true))
  })
  expect(screen.queryByText(excerpt)).toBeNull()
  expect(perform).toHaveBeenCalledTimes(2)
})
