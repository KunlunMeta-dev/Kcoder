import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { requestLocalExecutor } from '@/host/localExecutor'
import {
  captureAccountContextRevision,
  listenAccountContextChanges,
} from '@/kcoder/accountContextEvents'
import type { TeamNotebookChange, TeamNotebookPage } from '@/kcoder/gateway/runtime/teamWork'
import { createRandomUuid } from '@/lib/random-id'
import type { PilotProps } from './KnowledgeFeedbackPilot'

export type NotebookProps = Pick<PilotProps, 'root' | 'graph' | 'active' | 'labels' | 'isCurrent'>
type Mutation = { revision: number; requestId: string; change: TeamNotebookChange }
type Response = { notebook?: TeamNotebookPage; notebookError?: 'changed' | 'full' | 'invalid' }

export function useProjectNotebook({ root, graph, isCurrent, active }: NotebookProps) {
  const { deviceId, workspacePath, workId, threadId } = root
  const { graphId, graphRevision } = graph
  const [account] = useState(() => captureAccountContextRevision())
  const [page, setPage] = useState<TeamNotebookPage>()
  const [issue, setIssue] = useState<Response['notebookError'] | 'read' | 'uncertain'>()
  const [writing, setWriting] = useState(false)
  const [pending, setPending] = useState<Mutation>()
  const operation = useRef<{ controller: AbortController; write: boolean } | null>(null)
  const current = () => account(deviceId) && isCurrent()

  const run = async (op?: Mutation, background = false) => {
    if (!current() || !active || operation.current?.write || (background && operation.current))
      return false
    operation.current?.controller.abort()
    const controller = new AbortController()
    operation.current = { controller, write: !!op }
    const valid = () => !controller.signal.aborted && current()
    if (op) setWriting(true)
    try {
      const response = await requestLocalExecutor<Response>(
        'runtime.teamWork.request',
        {
          deviceId,
          workspacePath,
          workId,
          threadId,
          method: op ? 'team/notebook/update' : 'team/notebook/read',
          body: { graphId, graphRevision, ...op },
        },
        { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]) }
      )
      if (!valid()) return false
      if (response.notebookError) {
        setPending(undefined)
        setIssue(response.notebookError)
        return false
      }
      const result = response.notebook
      if (
        !result ||
        result.graphId !== graphId ||
        result.graphRevision !== graphRevision ||
        (result.requestId ?? null) !== (op?.requestId ?? null)
      )
        throw Error('TEAM_NOTEBOOK_UNVERIFIED')
      setPage(old =>
        old && old.revision === result.revision && old.graphRevision === graphRevision
          ? old
          : result
      )
      if (op) setPending(undefined)
      setIssue(old => (background && old !== 'read' ? old : undefined))
      return true
    } catch {
      if (valid()) {
        if (op) setPending(op)
        setIssue(op ? 'uncertain' : 'read')
      }
      return false
    } finally {
      if (operation.current?.controller === controller) {
        operation.current = null
        if (op) setWriting(false)
      }
    }
  }

  const poll = useEffectEvent(() => {
    if (!document.hidden && !pending) void run(undefined, true)
  })
  useEffect(() => {
    const stop = listenAccountContextChanges(changed => {
      if (changed !== deviceId) return
      operation.current?.controller.abort()
      setPage(undefined)
      setPending(undefined)
    })
    const timer = window.setInterval(poll, 8000)
    document.addEventListener('visibilitychange', poll)
    return () => {
      stop()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', poll)
      operation.current?.controller.abort()
      operation.current = null
    }
  }, [deviceId, workspacePath, workId, threadId, graphId])
  useEffect(() => {
    if (!active) return
    const initial = window.setTimeout(poll, 0)
    return () => window.clearTimeout(initial)
  }, [active, graphRevision])
  const save = (change: TeamNotebookChange) =>
    page && !pending
      ? run({ change, requestId: createRandomUuid(), revision: page.revision })
      : Promise.resolve(false)
  return {
    page: current() ? page : undefined,
    current,
    issue,
    writing,
    pending,
    save,
    reconcile: () => (pending ? run(pending) : Promise.resolve(false)),
    refresh: () => run(),
  }
}
