import { WIDGET_LIMITS } from './types'

// The iframe may report several intermediate layouts as fonts, axes or images
// settle. Only the final height should move the surrounding conversation.
const quietMs = 140
const growthDeadlineMs = 900

export function createWidgetHeightObserver(commit: (height: number, growing: boolean) => void) {
  let quiet: ReturnType<typeof setTimeout> | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  let latest: number | undefined
  let peak = 0
  let disposed = false

  function reset() {
    clearTimeout(quiet)
    clearTimeout(deadline)
    quiet = deadline = undefined
    latest = undefined
    peak = 0
  }
  return {
    resize(value: number) {
      if (disposed || !Number.isFinite(value)) return
      const height = Math.max(WIDGET_LIMITS.minHeight, Math.ceil(value))
      if (height === latest) return
      latest = height
      peak = Math.max(peak, height)
      clearTimeout(quiet)
      quiet = setTimeout(() => {
        reset()
        commit(height, false)
      }, quietMs)
      // An animated chart might never settle. Give it room, but don't bounce
      // between its smallest and largest frames on every animation cycle.
      deadline ??= setTimeout(() => {
        deadline = undefined
        commit(peak, true)
        peak = latest ?? 0
      }, growthDeadlineMs)
    },
    dispose() {
      disposed = true
      reset()
    },
  }
}
