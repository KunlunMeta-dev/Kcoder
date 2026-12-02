import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { sortPinnedRooms, useGroupRoomPins } from './groupRoomPins'

describe('group room pins', () => {
  afterEach(() => localStorage.clear())

  it('recovers old generation-scoped pins without reviving them after an explicit unpin', () => {
    const old = JSON.stringify(['pins-legacy', '/owned', 7])
    const current = JSON.stringify(['pins-legacy', '/owned', 0])
    localStorage.setItem(`kcoder.groupChat.pinnedRooms.v1:${old}`, JSON.stringify(['kept-room']))
    localStorage.setItem(`kcoder.groupChat.pinnedRooms.v1:${JSON.stringify(['pins-legacy', '/other', 7])}`, JSON.stringify(['foreign-room']))
    const view = renderHook(() => useGroupRoomPins('pins-stable-account', current))
    expect(view.result.current.pins).toEqual(['kept-room'])
    act(() => view.result.current.toggle('kept-room'))
    expect(view.result.current.pins).toEqual([])
    expect(renderHook(() => useGroupRoomPins('pins-stable-account', current)).result.current.pins).toEqual([])
    expect(localStorage.getItem(`kcoder.groupChat.pinnedRooms.v1:${old}`)).not.toBeNull()
  })

  it('keeps pins by room ID per scope and survives a new hook', () => {
    const { result } = renderHook(() => useGroupRoomPins('scope-a'))
    act(() => result.current.toggle('room-2'))
    act(() => result.current.toggle('room-3'))
    expect(result.current.pins).toEqual(['room-3', 'room-2'])
    expect(renderHook(() => useGroupRoomPins('scope-b')).result.current.pins).toEqual([])
    act(() => result.current.toggle('room-3'))
    expect(result.current.pins).toEqual(['room-2'])
    expect(JSON.parse(localStorage.getItem('kcoder.groupChat.pinnedRooms.v1:scope-a')!)).toEqual([
      'room-2',
    ])
  })

  it('puts pinned rooms first and keeps the rest in order', () => {
    const rooms = ['a', 'b', 'c', 'd'].map(roomId => ({ roomId }))
    expect(sortPinnedRooms(rooms, ['c', 'b']).map(room => room.roomId)).toEqual([
      'c',
      'b',
      'a',
      'd',
    ])
  })
})
