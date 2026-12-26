import { useCallback, useLayoutEffect, useRef } from 'react'
import {
  issueKnowledgeHubFence,
  type KnowledgeHubRequestFence,
  type KnowledgeHubViewScope,
} from '../../../../shared/knowledgeHubLogic'

export {
  compareKnowledgeHubScope,
  sameViewScope,
  viewScopeOf,
  type KnowledgeHubRequestFence,
  type KnowledgeHubResultScope,
  type KnowledgeHubScopeVerdict,
  type KnowledgeHubViewScope,
} from '../../../../shared/knowledgeHubLogic'

/**
 * Issue fences for asynchronous Knowledge Hub reads. Every await re-checks the
 * component lifetime, target scope and connection projection before writing state.
 */
export function useKnowledgeHubFence(
  view: KnowledgeHubViewScope,
  isTargetCurrent: () => boolean,
  onAhead: () => void
): () => KnowledgeHubRequestFence {
  const latest = useRef(view)
  const alive = useRef(true)
  const ahead = useRef(onAhead)
  useLayoutEffect(() => {
    latest.current = view
    ahead.current = onAhead
  })
  useLayoutEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  return useCallback(
    () =>
      issueKnowledgeHubFence(
        () => latest.current,
        () => alive.current && isTargetCurrent(),
        () => ahead.current()
      ),
    [isTargetCurrent]
  )
}

// An old tab or dialog may finish after a different document has been opened
// in the same connection. Neither its result nor its denial owns the new view.
export function useKnowledgeHubReadFence(parent: () => KnowledgeHubRequestFence) {
  const generation = useRef(0)
  useLayoutEffect(() => () => { generation.current++ }, [parent])
  return useCallback((): KnowledgeHubRequestFence => {
    const issued = generation.current
    const scope = parent()
    return {
      current: () => issued === generation.current && scope.current(),
      accept: result => issued === generation.current && scope.accept(result),
    }
  }, [parent])
}

/** `HH:MM` in the selected locale, for "last failed at" notices. */
export function formatClockTime(timestamp: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(timestamp)
}
