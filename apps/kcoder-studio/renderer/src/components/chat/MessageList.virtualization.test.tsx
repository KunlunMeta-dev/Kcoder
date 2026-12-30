import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { MessageList } from './MessageList'
import {
  clearRuntimeConversationCacheForTests,
  getConversationVirtualMeasurements,
} from '@/features/workbench/runtimeConversationCache'
import '@/i18n'

const { useVirtualizerMock } = vi.hoisted(() => ({
  useVirtualizerMock: vi.fn(),
}))

vi.mock('@/lib/runtime-environment', () => ({
  isGatewayRuntime: () => true,
}))

vi.mock('@tanstack/react-virtual', () => ({
  defaultRangeExtractor: (range: { startIndex: number; endIndex: number }) =>
    Array.from(
      { length: range.endIndex - range.startIndex + 1 },
      (_, index) => range.startIndex + index
    ),
  useVirtualizer: (options: {
    count: number
    getItemKey: (index: number) => string | number
    rangeExtractor: (range: {
      startIndex: number
      endIndex: number
      overscan: number
      count: number
    }) => number[]
  }) => {
    useVirtualizerMock(options)
    const visibleIndexes = options.rangeExtractor({
      startIndex: Math.max(0, options.count - 2),
      endIndex: options.count - 1,
      overscan: 2,
      count: options.count,
    })
    return {
      getDistanceFromEnd: () => 0,
      getTotalSize: () => 10_000,
      getVirtualItems: () =>
        visibleIndexes.map(index => ({
          index,
          key: options.getItemKey(index),
          start: index * 120,
        })),
      measureElement: vi.fn(),
      takeSnapshot: () => [
        { index: 0, key: options.getItemKey(0), start: 32, end: 132, size: 100, lane: 0 },
      ],
    }
  },
}))

describe('MessageList Gateway virtualization', () => {
  afterEach(() => {
    clearRuntimeConversationCacheForTests()
    useVirtualizerMock.mockClear()
    vi.unstubAllGlobals()
  })

  test('an unmounted viewport cannot seed an offset beyond short conversation history', () => {
    render(
      <MessageList messages={buildMessages(6, 'unmounted')} scrollElementRef={{ current: null }} />
    )
    expect(useVirtualizerMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ initialOffset: 0 })
    )
  })

  test.each([false, true])('reuses measured layout while toggling scroll follow (streaming=%s)', async streaming => {
    const { Virtualizer } = await vi.importActual<typeof import('@tanstack/react-virtual')>(
      '@tanstack/react-virtual'
    )
    const messages = buildMessages(2000, 'long')
    const rows = streaming ? [
      ...messages,
      { id: 'stream', role: 'assistant' as const, status: 'streaming' as const, content: 'working' },
    ] : messages
    const props = { messages: rows, scrollElementRef: { current: createScrollElement(800) } }
    const view = render(<MessageList {...props} />)
    let estimates = 0
    const options = () => {
      const current = useVirtualizerMock.mock.lastCall![0]
      return {
        ...current,
        estimateSize(index: number) {
          estimates++
          return current.estimateSize(index)
        },
      }
    }
    const virtualizer = new Virtualizer(options())
    const height = virtualizer.getTotalSize()
    expect(estimates).toBe(rows.length)
    estimates = 0
    view.rerender(<MessageList {...props} followBottom={false} />)
    virtualizer.setOptions(options())
    expect(virtualizer.getTotalSize()).toBe(height)
    expect(estimates).toBe(0)

    if (streaming) {
      const next = [...rows]
      next[next.length - 1] = { ...rows.at(-1)!, content: 'working on a longer response' }
      view.rerender(<MessageList {...props} messages={next} followBottom={false} />)
      virtualizer.setOptions(options())
      expect(virtualizer.getTotalSize()).toBe(height)
      expect(estimates).toBe(0)

      const settled = [...next]
      settled[settled.length - 1] = { ...next.at(-1)!, status: 'done' }
      view.rerender(<MessageList {...props} messages={settled} followBottom={false} />)
      virtualizer.setOptions(options())
      expect(virtualizer.getTotalSize()).not.toBe(height)
      expect(estimates).toBeGreaterThan(0)
    }

    // Changing the item order must still invalidate the previous measurement keys.
    const reordered = [...rows]
    ;[reordered[1], reordered[2]] = [reordered[2], reordered[1]]
    view.rerender(<MessageList {...props} messages={reordered} followBottom={false} />)
    virtualizer.setOptions(options())
    virtualizer.getTotalSize()
    expect(virtualizer.measurementsCache[1]?.key).toBe('user-2')
    expect(virtualizer.measurementsCache[2]?.key).toBe('user-1')
  })

  test('uses the unified virtual layout for short conversations', () => {
    const intersectionObserver = vi.fn()
    vi.stubGlobal('IntersectionObserver', intersectionObserver)

    render(
      <MessageList
        messages={buildMessages(5, 'short')}
        scrollElementRef={{ current: createScrollElement(1_000) }}
      />
    )

    expect(screen.getAllByTestId('message-user')).toHaveLength(5)
    expect(screen.getByText('short message 0').closest('[data-index]')).toHaveStyle({
      position: 'absolute',
    })
    expect(useVirtualizerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        anchorTo: 'end',
        count: 5,
        enabled: true,
        overscan: 2,
      })
    )
    expect(intersectionObserver).not.toHaveBeenCalled()
  })

  test('keeps only the end-anchored overscan range mounted for long conversations', () => {
    render(
      <MessageList
        messages={buildMessages(100, 'long')}
        scrollElementRef={{ current: createScrollElement(200) }}
      />
    )

    expect(screen.getByText('long message 99')).toBeInTheDocument()
    expect(screen.getByText('long message 98')).toBeInTheDocument()
    expect(screen.queryByText('long message 0')).not.toBeInTheDocument()
    expect(screen.getAllByTestId('message-user')).toHaveLength(2)
  })

  test('measures the rows between peer cards before the first upward scroll and bounds long histories', () => {
    const rows = (n: number) => buildMessages(n, 'mixed').map((message, index) =>
      [6, 7, 11, 15, 17, 25].includes(index)
        ? { ...message, role: 'system' as const, peerAgent: null }
        : message)
    const scrollElementRef = { current: createScrollElement(800) }
    const view = render(<MessageList messages={rows(27)} scrollElementRef={scrollElementRef} />)
    const cards = screen.getAllByTestId('peer-agent-message')
    expect(cards).toHaveLength(6)
    expect(screen.getAllByTestId('message-user')).toHaveLength(21)
    expect(cards.every(card => card.hasAttribute('data-scroll-anchor'))).toBe(true)
    view.rerender(<MessageList messages={rows(200)} scrollElementRef={scrollElementRef} />)
    expect(screen.getAllByTestId('peer-agent-message')).toHaveLength(6)
    expect(screen.getAllByTestId('message-user')).toHaveLength(2)
  })

  test('cannot independently follow a clamped bottom after the conversation owner pauses', () => {
    render(
      <MessageList
        messages={buildMessages(5, 'paused')}
        scrollElementRef={{ current: createScrollElement(1000) }}
        followBottom={false}
      />
    )
    expect(useVirtualizerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        anchorTo: 'start',
        enabled: true,
      })
    )
  })

  test('keeps a forced navigation target in the virtual range', () => {
    render(
      <MessageList
        messages={buildMessages(100, 'navigation')}
        scrollElementRef={{ current: createScrollElement(200) }}
        forceVirtualMessageId="user-80"
      />
    )

    expect(screen.getByText('navigation message 80')).toBeInTheDocument()
    expect(screen.getByText('navigation message 99')).toBeInTheDocument()
  })

  test('restores and persists the TanStack measurement snapshot', () => {
    const messages = buildMessages(20, 'measured')
    const props = {
      conversationKey: 'measured-conversation',
      messages,
      scrollElementRef: { current: createScrollElement(200) },
    }
    const firstRender = render(<MessageList {...props} />)
    firstRender.unmount()

    expect(getConversationVirtualMeasurements('measured-conversation')).toEqual([
      expect.objectContaining({ key: 'user-0', size: 100, start: 32 }),
    ])

    useVirtualizerMock.mockClear()
    render(<MessageList {...props} />)

    expect(useVirtualizerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        initialMeasurementsCache: [
          expect.objectContaining({ key: 'user-0', size: 100, start: 32 }),
        ],
      })
    )
  })
})

function buildMessages(count: number, prefix: string) {
  return Array.from({ length: count }, (_, index) => ({
    id: `user-${index}`,
    role: 'user' as const,
    content: `${prefix} message ${index}`,
    status: 'done' as const,
    createdAt: '2026-07-24T00:00:00Z',
  }))
}

function createScrollElement(clientHeight: number): HTMLDivElement {
  const scrollElement = document.createElement('div')
  Object.defineProperty(scrollElement, 'clientHeight', {
    configurable: true,
    value: clientHeight,
  })
  Object.defineProperty(scrollElement, 'clientWidth', {
    configurable: true,
    value: 800,
  })
  return scrollElement
}
