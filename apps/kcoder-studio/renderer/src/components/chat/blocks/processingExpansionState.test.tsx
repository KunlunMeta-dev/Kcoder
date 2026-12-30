import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import {
  clearPersistentProcessingExpansions,
  usePersistentProcessingExpansion,
  useProcessingExpansionSnapshot,
} from './processingExpansionState'

afterEach(() => { cleanup(); clearPersistentProcessingExpansions() })

test('unrelated renders do not scan thousands of unchanged disclosure keys', () => {
  let reads = 0
  const keys = new Proxy(Array.from({ length: 2000 }, (_, index) => `key-${index}`), {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) reads++
      return Reflect.get(target, property, receiver)
    },
  })
  const writer = renderHook(() => usePersistentProcessingExpansion('key-1999'))
  const reader = renderHook(() => useProcessingExpansionSnapshot(keys))
  act(() => writer.result.current[1](true))
  const snapshot = reader.result.current
  expect(snapshot.get('key-1999')).toBe(true)
  reads = 0
  reader.rerender()
  expect(reads).toBe(0)
  expect(reader.result.current).toBe(snapshot)
  act(() => writer.result.current[1](false))
  expect(reader.result.current.get('key-1999')).toBe(false)
  expect(snapshot.get('key-1999')).toBe(true)
})

test.each([{ keys: [] }, { keys: ['selected'] }])('unrelated folds do not redraw a snapshot of $keys', ({ keys }) => {
  let renders = 0
  const reader = renderHook(() => { renders++; return useProcessingExpansionSnapshot(keys) })
  const writer = renderHook(() => usePersistentProcessingExpansion('other'))
  const before = reader.result.current, count = renders
  act(() => writer.result.current[1](true))
  expect(reader.result.current).toBe(before)
  expect(renders).toBe(count)
})

test('selected folds update, retain explicit false and reread immediately when keys change', () => {
  const writer = renderHook(() => usePersistentProcessingExpansion('selected'))
  const other = renderHook(() => usePersistentProcessingExpansion('other'))
  const reader = renderHook(({ keys }) => useProcessingExpansionSnapshot(keys), {
    initialProps: { keys: ['selected'] },
  })
  expect(reader.result.current.has('selected')).toBe(false)
  act(() => writer.result.current[1](true))
  expect(reader.result.current.get('selected')).toBe(true)
  act(() => writer.result.current[1](false))
  expect(reader.result.current.get('selected')).toBe(false)
  act(() => other.result.current[1](true))
  expect(reader.result.current.has('other')).toBe(false)
  reader.rerender({ keys: ['other'] })
  expect([...reader.result.current]).toEqual([['other', true]])
  reader.rerender({ keys: ['selected'] })
  expect([...reader.result.current]).toEqual([['selected', false]])
  act(() => clearPersistentProcessingExpansions())
  expect(reader.result.current.size).toBe(0)
})
