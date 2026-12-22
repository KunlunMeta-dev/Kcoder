import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useTaskTitleScroll } from './useTaskTitleScroll'

function Row({ title, suspended = false, dragging = false }: {
  title: string
  suspended?: boolean
  dragging?: boolean
}) {
  const { clip, enter, leave, reset } = useTaskTitleScroll(title, suspended)
  return (
    <div data-testid="row" data-dragging={dragging} onMouseEnter={enter} onMouseLeave={leave} onPointerDown={reset}>
      <span ref={clip} data-testid="title">
        <span>{title}</span>
      </span>
    </div>
  )
}

function assemble({ width = 100, textWidth = 220, reducedMotion = false } = {}) {
  const observers: MockResizeObserver[] = []
  class MockResizeObserver {
    observe = vi.fn()
    disconnect = vi.fn()
    constructor(readonly notify: () => void) { observers.push(this) }
  }
  vi.stubGlobal('ResizeObserver', MockResizeObserver)
  const preference = { matches: reducedMotion, addEventListener: vi.fn(), removeEventListener: vi.fn() }
  vi.stubGlobal('matchMedia', vi.fn(() => preference))
  const view = render(<Row title="An ordinary synthetic title" />)
  const row = view.getByTestId('row')
  const clip = view.getByTestId('title')
  const inner = clip.firstElementChild as HTMLElement
  let offset = 0
  Object.defineProperty(clip, 'clientWidth', { get: () => width })
  Object.defineProperty(inner, 'offsetWidth', { get: () => textWidth })
  vi.spyOn(inner, 'getBoundingClientRect').mockImplementation(() => new DOMRect(offset, 0, textWidth, 20))
  vi.spyOn(window, 'getComputedStyle').mockImplementation(() => ({
    transform: `matrix(1, 0, 0, 1, ${offset}, 0)`,
  } as CSSStyleDeclaration))
  const mockAnimation = () => ({
    cancel: vi.fn(), currentTime: null as number | null, onfinish: null as null | (() => void),
  })
  const animate = vi.fn<(frames: Keyframe[], options: KeyframeAnimationOptions) => ReturnType<typeof mockAnimation>>(mockAnimation)
  Object.defineProperty(inner, 'animate', { value: animate })

  return { ...view, row, clip, inner, animate, observers, preference,
    move: (next: number) => { offset = next },
    resize: (next: number) => { width = next },
    resizeText: (next: number) => { textWidth = next },
  }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('sidebar title scroll', () => {
  it('loops across the hidden text and returns smoothly from the current transform', () => {
    const { row, clip, animate, observers, move } = assemble()
    fireEvent.mouseEnter(row)
    expect(animate.mock.calls[0][1].iterations).toBe(Infinity)
    expect(animate.mock.calls[0][0].map(frame => frame.transform)).toContain('translateX(-120px)')
    expect(clip.style.textOverflow).toBe('clip')
    const original = animate.mock.results[0].value
    move(-42)
    fireEvent.mouseLeave(row)
    expect(observers[0].disconnect).toHaveBeenCalledOnce()
    expect(original.cancel).toHaveBeenCalledOnce()
    expect(animate.mock.calls[1][0]).toEqual([
      { transform: 'matrix(1, 0, 0, 1, -42, 0)' },
      { transform: 'translateX(0)' },
    ])
    expect(animate.mock.calls[1][1].duration).toBe(480)
    const returning = animate.mock.results[1].value
    returning.onfinish?.()
    expect(clip.style.textOverflow).toBe('')
  })

  it('restarts from the current position when hovering during the return', () => {
    const { row, clip, animate, move, observers } = assemble()
    fireEvent.mouseEnter(row)
    move(-60)
    fireEvent.mouseLeave(row)
    const returning = animate.mock.results[1].value
    move(-30)
    fireEvent.mouseEnter(row)
    const replay = animate.mock.results[2].value
    expect(returning.cancel).toHaveBeenCalledOnce()
    expect(replay.currentTime).toBeCloseTo(650 + (120 / 0.026) / 4)
    returning.onfinish?.()
    observers[0].notify()
    expect(animate).toHaveBeenCalledTimes(3)
    expect(clip.style.textOverflow).toBe('clip')
    expect(replay.cancel).not.toHaveBeenCalled()
  })

  it('leaves short titles static and measures again when the side panel narrows', () => {
    const { row, clip, inner, unmount, resize, resizeText, animate, observers } = assemble({ width: 220, textWidth: 180 })
    fireEvent.mouseEnter(row)
    expect(animate).not.toHaveBeenCalled()
    expect(observers[0].observe).toHaveBeenCalledWith(inner)
    resize(130)
    observers[0].notify()
    expect(animate.mock.calls[0][0].map(frame => frame.transform)).toContain('translateX(-50px)')
    resizeText(190)
    observers[0].notify()
    expect(animate.mock.calls[1][0].map(frame => frame.transform)).toContain('translateX(-60px)')
    resize(250)
    observers[0].notify()
    expect(animate.mock.results[0].value.cancel).toHaveBeenCalledOnce()
    expect(animate.mock.results[1].value.cancel).toHaveBeenCalledOnce()
    expect(clip.style.textOverflow).toBe('')
    unmount()
    expect(observers[0].disconnect).toHaveBeenCalledOnce()
    observers[0].notify()
    expect(animate).toHaveBeenCalledTimes(2)
  })

  it('releases the animation during rename or drag without starting a second one', () => {
    const { row, clip, animate, observers, rerender, preference } = assemble()
    fireEvent.mouseEnter(row)
    rerender(<Row title="An ordinary synthetic title" suspended />)
    expect(animate.mock.results[0].value.cancel).toHaveBeenCalledOnce()
    expect(clip.style.textOverflow).toBe('')
    expect(preference.removeEventListener).toHaveBeenCalledOnce()
    expect(observers[0].disconnect).toHaveBeenCalledOnce()
    fireEvent.mouseLeave(row)
    fireEvent.mouseEnter(row)
    expect(animate).toHaveBeenCalledOnce()

    rerender(<Row title="Changed title" />)
    fireEvent.mouseLeave(row)
    fireEvent.mouseEnter(row)
    fireEvent.pointerDown(row)
    expect(animate.mock.results[1].value.cancel).toHaveBeenCalledOnce()
    expect(clip.style.textOverflow).toBe('')
    rerender(<Row title="Changed title" dragging />)
    fireEvent.mouseLeave(row)
    fireEvent.mouseEnter(row)
    expect(animate).toHaveBeenCalledTimes(2)
  })

  it('respects reduced-motion preference without starting an observer', () => {
    const { row, animate, observers } = assemble({ reducedMotion: true })
    fireEvent.mouseEnter(row)
    expect(animate).not.toHaveBeenCalled()
    expect(observers).toHaveLength(0)
  })
})
