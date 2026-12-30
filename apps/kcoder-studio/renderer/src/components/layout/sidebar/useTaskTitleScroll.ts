import { useCallback, useLayoutEffect, useRef } from 'react'

const START = 'translateX(0)'
const HOLD = 650
const LOOP_RETURN = 850
const REVEAL_SPEED = 0.026

function bindTitleMotion(box: HTMLSpanElement) {
  const child = box.firstElementChild
  const owner = box.ownerDocument.defaultView
  if (!(child instanceof HTMLElement) || !owner) return null
  const text: HTMLElement = child
  const view: Window = owner

  let suspended = false
  let hovering = false
  let animation: Animation | null = null
  let observer: ResizeObserver | null = null
  let motionPreference: MediaQueryList | null = null
  let measuredDistance = 0

  function cancelAnimation() {
    const active = animation
    animation = null
    active?.cancel()
  }

  function stopObserving() {
    hovering = false
    observer?.disconnect()
    observer = null
    motionPreference?.removeEventListener('change', onMotionPreference)
    motionPreference = null
  }

  function restoreEllipsis() {
    box.style.removeProperty('text-overflow')
    text.style.removeProperty('display')
  }

  function reset() {
    stopObserving()
    cancelAnimation()
    measuredDistance = 0
    restoreEllipsis()
  }

  function onMotionPreference(event: MediaQueryListEvent) {
    if (event.matches) reset()
  }

  function enter() {
    if (suspended || hovering || !text.animate || box.closest('[data-dragging="true"]')) return
    motionPreference = view.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null
    if (motionPreference?.matches) {
      motionPreference = null
      return
    }
    hovering = true
    motionPreference?.addEventListener('change', onMotionPreference)
    measure()
    if (typeof ResizeObserver !== 'undefined') {
      const current = new ResizeObserver(() => {
        if (observer === current) measure()
      })
      observer = current
      current.observe(box)
      current.observe(text)
    }
  }

  function measure() {
    if (!hovering) return
    if (suspended || box.closest('[data-dragging="true"]')) {
      reset()
      return
    }
    const offset = animation ? text.getBoundingClientRect().left - box.getBoundingClientRect().left : 0
    const width = box.clientWidth
    text.style.display = 'inline-block'
    const distance = width > 0 ? Math.max(0, text.offsetWidth - width) : 0
    if (!distance) {
      cancelAnimation()
      measuredDistance = 0
      restoreEllipsis()
      return
    }
    if (observer && distance === measuredDistance && animation) return
    measuredDistance = distance
    cancelAnimation()
    box.style.textOverflow = 'clip'
    const travel = Math.max(900, distance / REVEAL_SPEED)
    const duration = travel + HOLD * 2 + LOOP_RETURN
    const end = `translateX(-${distance}px)`
    animation = text.animate([
      { transform: START },
      { transform: START, offset: HOLD / duration },
      { transform: end, offset: (HOLD + travel) / duration },
      { transform: end, offset: (2 * HOLD + travel) / duration, easing: 'ease-in-out' },
      { transform: START },
    ], { duration, iterations: Infinity })
    if (offset < 0) animation.currentTime = HOLD + travel * Math.min(1, -offset / distance)
  }

  function leave() {
    stopObserving()
    measuredDistance = 0
    if (!animation) return
    const transform = view.getComputedStyle(text).transform
    cancelAnimation()
    if (transform === 'none' || !transform) {
      restoreEllipsis()
      return
    }
    const returning = text.animate([{ transform }, { transform: START }], {
      duration: 480, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
    })
    animation = returning
    returning.onfinish = () => {
      if (animation === returning) reset()
    }
  }

  return {
    enter, leave, reset,
    configure(active: boolean) {
      suspended = active
      reset()
    },
  }
}

/** Animate the visible text of a single row. React owns the title and its accessibility tree. */
export function useTaskTitleScroll(title: string, suspended: boolean) {
  const motion = useRef<ReturnType<typeof bindTitleMotion>>(null)
  const clip = useCallback((element: HTMLSpanElement | null) => {
    motion.current?.reset()
    motion.current = element ? bindTitleMotion(element) : null
  }, [])
  const enter = useCallback(() => { motion.current?.enter() }, [])
  const leave = useCallback(() => { motion.current?.leave() }, [])
  const reset = useCallback(() => { motion.current?.reset() }, [])
  useLayoutEffect(() => {
    motion.current?.configure(suspended)
  }, [title, suspended])

  return { clip, enter, leave, reset }
}
