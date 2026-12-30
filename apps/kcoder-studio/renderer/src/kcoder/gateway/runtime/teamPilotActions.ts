import { requestLocalExecutor } from '@/host/localExecutor'
import { createRandomUuid } from '@/lib/random-id'
import type { TeamGraph, TeamMethod, TeamOperation, TeamReply, TeamRoot } from './teamWork'

export function projectActions(root: TeamRoot, graph: TeamGraph, current: () => boolean) {
  const ask = async (method: TeamMethod, body: Record<string, unknown>, allowRefusal = false) => {
    if (!current()) throw Error('TEAM_SCOPE_CHANGED')
    const reply = await requestLocalExecutor<TeamReply>(
      'runtime.teamWork.request',
      { ...root, method, body },
      { signal: AbortSignal.timeout(30000) }
    )
    if (!current() || !reply || (reply.refused && !allowRefusal))
      throw Error('TEAM_OPERATION_UNAVAILABLE')
    return reply
  }
  const validate = async (method: 'team/read' | 'team/knowledge/read') => {
    const response = await ask(method, { graphId: graph.graphId })
    const g = response.graph
    if (
      !g ||
      g.graphId !== graph.graphId ||
      g.graphRevision !== graph.graphRevision ||
      g.threadId !== root.threadId ||
      g.workId !== root.workId ||
      g.resultId !== graph.resultId ||
      g.state !== graph.state
    )
      throw Error('TEAM_SNAPSHOT_CHANGED')
    return response
  }
  return {
    validate: () => validate('team/read'),
    feedback: {
      inspect: async (graphId: string) => {
        const { graph: currentGraph, feedback } = await ask('team/feedback/read', { graphId })
        if (
          !currentGraph ||
          !feedback ||
          currentGraph.graphId !== graphId ||
          feedback.graphId !== graphId ||
          feedback.graphRevision !== currentGraph.graphRevision
        )
          throw Error('TEAM_FEEDBACK_INVALID')
        return { graph: currentGraph, view: feedback }
      },
      outputs: async (expected: TeamGraph) => {
        const { graph: g, outputs } = await ask('team/result/read', { graphId: expected.graphId })
        if (
          !g ||
          g.graphId !== expected.graphId ||
          g.graphRevision !== expected.graphRevision ||
          g.resultId !== expected.resultId ||
          !outputs?.length ||
          outputs.length !== g.nodes.length
        )
          throw Error('TEAM_FEEDBACK_INVALID')
        return outputs
      },
      submit: async (
        method: 'team/feedback/assign' | 'team/feedback/review',
        body: Record<string, unknown>
      ) => {
        const reply = await ask(method, body, true)
        if (reply.refused) return
        const op = reply.operation
        if (
          !op ||
          op.method !== method ||
          op.requestId !== body.requestId ||
          op.state !== 'accepted' ||
          !reply.graph ||
          op.graphId !== reply.graph.graphId
        )
          throw Error('TEAM_RECEIPT_MISSING')
        return op
      },
    },
    assignment: async (
      action: string,
      nodeId: string,
      task: string,
      graphRevision: number,
      previous?: TeamReply['assignment']
    ) => {
      const historical = graphRevision !== graph.graphRevision
      if (
        !Number.isSafeInteger(graphRevision) ||
        graphRevision < 1 ||
        graphRevision > graph.graphRevision ||
        (historical && !['inspect', 'stop', 'reconcile'].includes(action)) ||
        (!historical && !graph.nodes.some(n => n.nodeId === nodeId)) ||
        (action !== 'inspect' &&
          (!previous?.ticket ||
            !previous.actions.includes(action) ||
            previous.nodeId !== nodeId ||
            previous.task !== task ||
            previous.graphId !== graph.graphId ||
            previous.graphRevision !== graphRevision))
      )
        throw Error('TEAM_ASSIGNMENT_INVALID')
      const requestId = createRandomUuid()
      const { assignment } = await ask('team/assignment', {
        graphId: graph.graphId,
        graphRevision,
        nodeId,
        task,
        requestId,
        action,
        ...(action === 'inspect' ? {} : { ticket: previous?.ticket }),
      })
      if (
        !assignment ||
        assignment.requestId !== requestId ||
        assignment.graphId !== graph.graphId ||
        assignment.nodeId !== nodeId ||
        assignment.task !== task ||
        assignment.graphRevision !== graphRevision ||
        (action !== 'inspect' && assignment.assignmentId !== previous?.assignmentId) ||
        (historical && assignment.actions.some(a => !['stop', 'reconcile'].includes(a)))
      )
        throw Error('TEAM_ASSIGNMENT_RECEIPT_INVALID')
      return assignment
    },
    peer: async (action: string, graphRevision: number, previous?: TeamReply['peerCheck']) => {
      if (
        !Number.isSafeInteger(graphRevision) ||
        graphRevision < 1 ||
        graphRevision > graph.graphRevision ||
        (graphRevision !== graph.graphRevision &&
          !['inspect', 'stop', 'reconcile'].includes(action))
      )
        throw Error('TEAM_CHECK_INVALID')
      if (
        action !== 'inspect' &&
        (!previous?.ticket ||
          previous.graphId !== graph.graphId ||
          previous.graphRevision !== graphRevision ||
          !previous.actions.includes(action))
      )
        throw Error('TEAM_CHECK_INVALID')
      const requestId = createRandomUuid()
      const { peerCheck } = await ask('team/peer-check', {
        graphId: graph.graphId,
        graphRevision,
        requestId,
        action,
        ...(action === 'inspect' ? {} : { ticket: previous?.ticket }),
      })
      if (
        !peerCheck ||
        peerCheck.graphId !== graph.graphId ||
        peerCheck.graphRevision !== graphRevision ||
        peerCheck.requestId !== requestId
      )
        throw Error('TEAM_CHECK_INVALID')
      if (graphRevision !== graph.graphRevision) {
        if (
          peerCheck.order.length ||
          peerCheck.actions.some(a => !['stop', 'reconcile'].includes(a))
        )
          throw Error('TEAM_CHECK_INVALID')
      } else {
        const count = graph.nodes.reduce((sum, node) => sum + node.dependsOn.length + 1, 0)
        const order = peerCheck.order.map(index => graph.nodes[index])
        if (
          count !== peerCheck.units ||
          (peerCheck.state === 'released' &&
            peerCheck.starts === 1 &&
            peerCheck.recovery === 'settled' &&
            (order.length !== graph.nodes.length ||
              order.some(
                (node, i) =>
                  !node ||
                  !node.dependsOn.every(dep =>
                    order.slice(0, i).some(prior => prior?.nodeId === dep)
                  )
              )))
        )
          throw Error('TEAM_CHECK_INVALID')
      }
      return peerCheck
    },
    check: async (action: 'run' | 'reconcile' | 'stop', revision: number) => {
      if (
        !Number.isSafeInteger(revision) ||
        revision < 1 ||
        revision > graph.graphRevision ||
        (action === 'run' && revision !== graph.graphRevision)
      )
        throw Error('TEAM_CHECK_INVALID')
      const { localCheck } = await ask('team/local-check', {
        action,
        graphId: graph.graphId,
        graphRevision: revision,
        requestId: 'topology-' + revision,
      })
      if (!localCheck) throw Error('TEAM_CHECK_INVALID')
      if (revision !== graph.graphRevision) {
        if (localCheck.order.length) throw Error('TEAM_CHECK_INVALID')
        return localCheck
      }
      if (localCheck.state === 'released' && localCheck.starts === 1) {
        const actual = graph.nodes.reduce((n, row) => n + row.dependsOn.length + 1, 0)
        const order = localCheck.order.map(i => graph.nodes[i])
        if (
          actual !== localCheck.actual ||
          order.length !== graph.nodes.length ||
          order.some(
            (row, index) =>
              !row ||
              !row.dependsOn.every(id => order.slice(0, index).some(dep => dep?.nodeId === id))
          )
        )
          throw Error('TEAM_CHECK_INVALID')
      }
      return localCheck
    },
    read: async () => (await validate('team/knowledge/read')).outputs ?? [],
    receipt: async (method: TeamMethod, requestId: string): Promise<TeamOperation | undefined> =>
      (await ask('team/operation/read', { method, requestId })).operation,
    write: async (
      method: 'team/plan/save' | 'team/knowledge/set',
      body: Record<string, unknown>
    ) => {
      const { operation } = await ask(method, body)
      if (!operation || operation.requestId !== body.requestId || operation.method !== method)
        throw Error('TEAM_RECEIPT_MISSING')
      return operation
    },
  }
}
