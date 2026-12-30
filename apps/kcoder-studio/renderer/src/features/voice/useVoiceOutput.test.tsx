import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useVoiceOutput } from './useVoiceOutput'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function fixture(onPlay?: () => Promise<void>) {
  const events: string[] = []
  const signals: AbortSignal[] = []
  const players: Player[] = []
  class Player {
    onended: (() => void) | null = null
    onerror: (() => void) | null = null
    currentTime = 0
    ended = false
    index = players.length
    constructor() {
      players.push(this)
    }
    play = vi.fn(async () => {
      events.push('play ' + this.index)
      await onPlay?.()
    })
    pause = vi.fn()
    removeAttribute = vi.fn()
    end() {
      this.ended = true
      events.push('end ' + this.index)
      this.onended?.()
    }
  }
  vi.stubGlobal('Audio', Player)
  const revoke = vi.fn()
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = () => 'blob:speech-' + players.length
      static revokeObjectURL = revoke
    }
  )
  const calls: Array<ReturnType<typeof Promise.withResolvers<Blob>>> = []
  const synthesize = vi.fn((text: string, signal: AbortSignal) => {
    events.push('request ' + calls.length)
    signals.push(signal)
    const next = Promise.withResolvers<Blob>()
    calls.push(next)
    return next.promise
  })
  const hook = renderHook(
    (ownerKey: string) => useVoiceOutput({ enabled: true, ownerKey, synthesize }),
    { initialProps: 'one' }
  )
  const resolve = async (index: number) => act(async () => calls[index].resolve(new Blob(['clip'])))
  return { events, signals, players, calls, synthesize, resolve, revoke, ...hook }
}

it('warms only the first clip and starts the second on confirmation while the first is pending', async () => {
  const f = fixture()
  const parts = ['开始。' + '甲'.repeat(61), '续'.repeat(100), '尾句']
  act(() => f.result.current.prepare('开始。', 'answer'))
  expect(f.calls).toHaveLength(0)
  for (const text of [parts[0], parts[0] + '续', parts.join('')])
    act(() => f.result.current.prepare(text, 'answer'))
  expect(f.events).toEqual(['request 0'])
  expect(f.result.current.status).toBe('idle')
  act(() => f.result.current.speakConfirmed(parts.join(''), 'answer'))
  expect(f.events).toEqual(['request 0', 'request 1'])
  await f.resolve(1)
  expect(f.players).toHaveLength(0)
  await f.resolve(0)
  expect(f.events).toEqual(['request 0', 'request 1', 'play 0'])
  await act(async () => f.players[0].end())
  expect(f.events.slice(-3)).toEqual(['end 0', 'play 1', 'request 2'])
  expect(f.synthesize.mock.calls.map(([text]) => text)).toEqual(parts)
  await f.resolve(2)
  await act(async () => f.players[1].end())
  act(() => f.players[2].end())
  expect(f.result.current.status).toBe('idle')
})

it('starts two bounded requests on confirmation if the renderer had no eligible streaming text', async () => {
  const f = fixture()
  act(() => f.result.current.speakConfirmed('文'.repeat(250), 'answer'))
  expect(f.synthesize.mock.calls.map(([text]) => text.length)).toEqual([64, 100])
  await f.resolve(1)
  expect(f.players).toHaveLength(0)
  await f.resolve(0)
  expect(f.events).toEqual(['request 0', 'request 1', 'play 0'])
})

it('waits for confirmation for a short answer even with many complete sentences', async () => {
  const f = fixture()
  const short = '已完成。还有别的事吗？'
  act(() => f.result.current.prepare(short, 'answer'))
  expect(f.calls).toHaveLength(0)
  act(() => f.result.current.speakConfirmed(short, 'answer'))
  expect(f.synthesize.mock.calls.map(([text]) => text)).toEqual([short])
  await f.resolve(0)
  expect(f.events).toEqual(['request 0', 'play 0'])
})

it('holds prepared audio until confirmation without requesting the same clip again', async () => {
  const f = fixture()
  const answer = '已完成。'.repeat(16)
  act(() => f.result.current.prepare(answer, 'answer'))
  await f.resolve(0)
  expect(f.players).toHaveLength(0)
  await act(async () => f.result.current.speakConfirmed(answer, 'answer'))
  expect(f.events).toEqual(['request 0', 'play 0'])
})

it('aborts rewritten leads without spending another speculative request in the same attempt', async () => {
  const f = fixture()
  const original = '原文。'.repeat(21) + '完。'
  act(() => f.result.current.prepare(original, 'answer', 'attempt'))
  act(() => f.result.current.prepare('更正。'.repeat(25), 'answer', 'attempt'))
  act(() => f.result.current.prepare('更正后的新段。'.repeat(12), 'answer-2', 'attempt'))
  expect(f.signals[0].aborted).toBe(true)
  expect(f.calls).toHaveLength(1)
  act(() => f.result.current.speakConfirmed('最终回答。', 'answer-2'))
  expect(f.synthesize.mock.calls.map(([text]) => text)).toEqual(['原文。'.repeat(21), '最终回答。'])
  await f.resolve(0)
  expect(f.players).toHaveLength(0)
  await f.resolve(1)
  expect(f.players).toHaveLength(1)
})

it('cancels preview and confirmed requests on owner change, unmount or stop', async () => {
  const f = fixture()
  act(() => f.result.current.prepare('原文。'.repeat(30), 'a'))
  f.rerender('two')
  expect(f.signals[0].aborted).toBe(true)
  act(() => f.result.current.prepare('新文。'.repeat(30), 'b'))
  act(() => f.result.current.speakConfirmed('新文。'.repeat(30) + '第二句。', 'b'))
  expect(f.calls).toHaveLength(3)
  act(() => f.result.current.stop())
  expect(f.signals.every(signal => signal.aborted)).toBe(true)
  act(() => f.result.current.prepare('下一轮。'.repeat(16), 'c'))
  f.unmount()
  expect(f.signals[3].aborted).toBe(true)
  for (let i = 0; i < 4; i++) await f.resolve(i)
  expect(f.players).toHaveLength(0)
})

it('prefetches exactly one segment during playback without duplicate requests or overlapping audio', async () => {
  const f = fixture()
  const parts = ['甲'.repeat(64), '乙'.repeat(100), '尾句']
  act(() => f.result.current.speak(parts.join(''), 'example'))
  expect(f.events).toEqual(['request 0'])
  await f.resolve(0)
  expect(f.events).toEqual(['request 0', 'play 0', 'request 1'])
  await f.resolve(1)
  expect(f.players).toHaveLength(1)
  expect(f.events).toHaveLength(3)
  await act(async () => f.players[0].end())
  expect(f.events).toEqual(['request 0', 'play 0', 'request 1', 'end 0', 'play 1', 'request 2'])
  expect(f.result.current).toMatchObject({ part: 2, total: 3, status: 'playing' })
  act(() => f.players[1].end())
  expect(f.result.current.status).toBe('loading')
  expect(f.calls).toHaveLength(3)
  await f.resolve(2)
  expect(f.synthesize.mock.calls.map(([text]) => text)).toEqual(parts)
  act(() => f.players[2].end())
  expect(f.revoke).toHaveBeenCalledTimes(3)
  expect(f.result.current.status).toBe('idle')
})
it('prefetches a streamed append while the current sentence is already playing', async () => {
  const f = fixture()
  act(() => f.result.current.speak('开始。', 'call', true))
  await f.resolve(0)
  act(() => f.result.current.speak('补充。', 'call', true))
  act(() => f.result.current.speak('结束。', 'call', true))
  expect(f.synthesize.mock.calls.map(([text]) => text)).toEqual(['开始。', '补充。'])
  await f.resolve(1)
  await act(async () => f.players[0].end())
  expect(f.synthesize.mock.calls.map(([text]) => text)).toEqual(['开始。', '补充。', '结束。'])
})

it('limits the first audible segment to 64 even when the first fragment is marked as an append', async () => {
  const f = fixture()
  const speech = '声'.repeat(164)
  act(() => f.result.current.speak(speech, 'first', true))
  expect(f.synthesize.mock.calls[0][0]).toHaveLength(64)
  await f.resolve(0)
  expect(f.synthesize.mock.calls[1][0]).toHaveLength(100)
  act(() => f.result.current.speak(speech, 'new-turn', true))
  expect(f.synthesize.mock.calls[2][0]).toHaveLength(64)
})

it('does not inherit the longer continuation budget in another conversation', async () => {
  const f = fixture()
  act(() => f.result.current.speak('短句', 'same'))
  await f.resolve(0)
  await act(async () => f.players[0].end())
  f.rerender('two')
  act(() => f.result.current.speak('新'.repeat(110), 'same', true))
  expect(f.synthesize.mock.calls[1][0]).toHaveLength(64)
})

it('uses the 100-character limit for appended text even after the first clip has ended', async () => {
  const f = fixture()
  act(() => f.result.current.speak('第一句。', 'call'))
  await f.resolve(0)
  await act(async () => f.players[0].end())
  act(() => f.result.current.speak('乙'.repeat(101), 'call', true))
  expect(f.synthesize.mock.calls[1][0]).toEqual('乙'.repeat(100))
  await f.resolve(1)
  expect(f.synthesize.mock.calls[2][0]).toEqual('乙')
})
it.each(['stop', 'switch', 'unmount'])(
  'aborts pending prefetch on %s and ignores late audio',
  async action => {
    const f = fixture()
    act(() => f.result.current.speak('甲'.repeat(200), 'owner'))
    await f.resolve(0)
    expect(f.calls).toHaveLength(2)
    if (action === 'switch') f.rerender('two')
    else if (action === 'unmount') f.unmount()
    else act(() => f.result.current.stop())
    expect(f.signals[1].aborted).toBe(true)
    expect(f.players[0].pause).toHaveBeenCalledOnce()
    await f.resolve(1)
    expect(f.players).toHaveLength(1)
    expect(f.calls).toHaveLength(2)
  }
)
it('delays reporting a failed prefetch until the current sound ends', async () => {
  const f = fixture()
  act(() => f.result.current.speak('甲'.repeat(200), 'example'))
  await f.resolve(0)
  await act(async () => f.calls[1].reject(new Error('failed')))
  expect(f.result.current.status).toBe('playing')
  act(() => f.players[0].end())
  await waitFor(() => expect(f.result.current.error).toBe('failed'))
  expect(f.calls).toHaveLength(2)
})

it('starts each player once even if play or an old ended callback is repeated', async () => {
  const f = fixture()
  const parts = ['甲'.repeat(64), '乙'.repeat(100), '丙'.repeat(100)]
  act(() => f.result.current.speak(parts.join(''), 'reply'))
  await f.resolve(0)
  const previousEnd = f.players[0].onended!
  await f.resolve(1)
  await act(async () => f.players[0].end())
  await act(async () => f.result.current.play())
  expect(f.players[1].play).toHaveBeenCalledOnce()
  await act(async () => previousEnd())
  expect(f.players[1].pause).not.toHaveBeenCalled()
  await f.resolve(2)
  await act(async () => f.players[1].end())
  expect(f.players.map(p => p.play.mock.calls.length)).toEqual([1, 1, 1])
  expect(f.synthesize.mock.calls.map(([text]) => text)).toEqual(parts)
})

it('resumes the same position and prefetched clip only after the last hold is released', async () => {
  const f = fixture()
  const { holdPlayback, hasPlayback } = f.result.current
  act(() => f.result.current.speak('甲'.repeat(100), 'reply'))
  expect(hasPlayback('reply')).toBe(true)
  await f.resolve(0)
  const player = f.players[0]
  player.currentTime = 2.5
  const first = holdPlayback('reply')
  const second = holdPlayback('reply')
  expect(player.pause).toHaveBeenCalledOnce()
  expect(hasPlayback('reply')).toBe(true)
  await f.resolve(1)
  first()
  first()
  act(() => f.result.current.play())
  expect(player.play).toHaveBeenCalledOnce()
  expect(f.signals.every(signal => !signal.aborted)).toBe(true)
  expect(f.revoke).not.toHaveBeenCalled()
  await act(async () => second())
  second()
  expect(player.play).toHaveBeenCalledTimes(2)
  expect(player.currentTime).toBe(2.5)
  expect(f.players).toHaveLength(1)
  await act(async () => player.end())
  expect(f.events).toEqual(['request 0', 'play 0', 'request 1', 'play 0', 'end 0', 'play 1'])
  act(() => f.players[1].end())
  expect(hasPlayback('reply')).toBe(false)
  expect(f.result.current.holdPlayback).toBe(holdPlayback)
  expect(f.result.current.hasPlayback).toBe(hasPlayback)
})

it('holds newly loaded audio and starts it once without another synthesis request', async () => {
  const f = fixture()
  act(() => f.result.current.speak('开始。', 'reply'))
  const release = f.result.current.holdPlayback('reply')
  await f.resolve(0)
  expect(f.events).toEqual(['request 0'])
  await act(async () => release())
  expect(f.events).toEqual(['request 0', 'play 0'])
})

it('does not replay a finished clip while its ended event is queued', async () => {
  const f = fixture()
  act(() => f.result.current.speak('甲'.repeat(100), 'reply'))
  await f.resolve(0)
  await f.resolve(1)
  f.players[0].ended = true
  const release = f.result.current.holdPlayback('reply')
  await act(async () => release())
  await act(async () => f.players[0].end())
  expect(f.events).toEqual(['request 0', 'play 0', 'request 1', 'end 0', 'play 1'])
})

it.each(['resolve', 'reject'] as const)(
  'ignores a late play %s after pausing and resuming the same player',
  async outcome => {
    const pending = Promise.withResolvers<void>()
    const f = fixture(vi.fn(async () => {}).mockReturnValueOnce(pending.promise))
    act(() => f.result.current.speak('甲'.repeat(100), 'reply'))
    await f.resolve(0)
    const release = f.result.current.holdPlayback('reply')
    expect(f.players[0].pause).toHaveBeenCalledOnce()
    if (outcome === 'resolve') {
      await act(async () => pending.resolve())
      expect(f.calls).toHaveLength(1)
    }
    await act(async () => release())
    if (outcome === 'reject')
      await act(async () => pending.reject(new DOMException('Paused', 'AbortError')))
    expect(f.result.current).toMatchObject({ status: 'playing', error: null })
    expect(f.events).toEqual(['request 0', 'play 0', 'play 0', 'request 1'])
  }
)

it('leaves blocked autoplay waiting for manual playback after a hold', async () => {
  const play = vi.fn(async () => {}).mockRejectedValueOnce(new DOMException('', 'NotAllowedError'))
  const f = fixture(play)
  act(() => f.result.current.speak('开始。', 'reply'))
  await f.resolve(0)
  expect(f.result.current.status).toBe('ready')
  expect(f.result.current.hasPlayback('reply')).toBe(false)
  const release = f.result.current.holdPlayback('reply')
  await act(async () => release())
  expect(play).toHaveBeenCalledOnce()
  await act(async () => f.result.current.play())
  expect(f.result.current.status).toBe('playing')
  expect(f.result.current.hasPlayback('reply')).toBe(true)
})

it('ignores other keys and owners even if the new player uses the same key', async () => {
  const f = fixture()
  const other = renderHook(() =>
    useVoiceOutput({ enabled: true, ownerKey: 'other', synthesize: f.synthesize })
  )
  act(() => f.result.current.speak('开始。', 'reply'))
  await f.resolve(0)
  expect(f.result.current.hasPlayback('different')).toBe(false)
  expect(other.result.current.hasPlayback('reply')).toBe(false)
  f.result.current.holdPlayback('different')()
  other.result.current.holdPlayback('reply')()
  expect(f.players[0].pause).not.toHaveBeenCalled()
  const release = f.result.current.holdPlayback('reply')
  act(() => other.result.current.speak('新回答。', 'reply'))
  await f.resolve(1)
  release()
  expect(f.players[0].play).toHaveBeenCalledOnce()
  expect(f.players[1].play).toHaveBeenCalledOnce()
  expect(f.players[1].pause).not.toHaveBeenCalled()
})

it.each(['stop', 'switch', 'unmount', 'replace'])(
  'cannot resume a held player after %s',
  async action => {
    const f = fixture()
    act(() => f.result.current.speak('开始。', 'reply'))
    await f.resolve(0)
    const release = f.result.current.holdPlayback('reply')
    if (action === 'switch') f.rerender('two')
    else if (action === 'unmount') f.unmount()
    else if (action === 'replace') act(() => f.result.current.speak('新回答。', 'reply'))
    else act(() => f.result.current.stop())
    release()
    expect(f.signals[0].aborted).toBe(true)
    expect(f.players[0].play).toHaveBeenCalledOnce()
    expect(f.revoke).toHaveBeenCalledOnce()
  }
)
