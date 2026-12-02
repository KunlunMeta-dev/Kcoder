import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { GroupChatControlResult } from '../../../../shared/generated/contracts'
import {
  groupPlanTaskPrompt,
  discardPendingPlanTask,
  handOffPlan,
  PlanTaskUnconfirmedError,
  readPendingPlanTask,
  type GroupPlanTaskTarget,
} from './groupPlanTask'

const control = fixtures.GroupChatControlResult[0].value as unknown as GroupChatControlResult
const room = { ...control.room, lastSequence: 40 }
const plan = { version: 2, sha256: 'b'.repeat(64) }
const labels = {
  intro: (topic: string, version: number) => `Carry out ${topic} v${version}`,
  conclusion: 'Conclusion',
  actions: 'Actions',
  verification: (text: string) => `Verify: ${text}`,
  plan: 'Full plan',
  instructions: 'Stop and ask when unsure.',
}

function gateway(fail = false) {
  const request = vi.fn(async (method: string) => {
    if (fail) throw new Error('GROUP_CHAT_STALE')
    expect(method).toBe('group/plan/toTask')
    return { room }
  })
  const client = {
    connect: vi.fn(async () => undefined),
    supportsExperimental: () => true,
    request,
  } as unknown as GatewayClient
  return { client, request }
}

function target(created = { threadId: 'thread-7' as string | undefined, throws: false }) {
  const createTask = vi.fn(async () => {
    if (created.throws) throw new Error('lost')
    return {
      accepted: true,
      deviceId: 'local',
      taskId: `kcoder:local:${created.threadId}`,
      workspacePath: '/work',
      runtime: 'kcoder',
      runtimeHandle: { threadId: created.threadId },
    }
  })
  const openTask = vi.fn(async () => undefined)
  const value: GroupPlanTaskTarget = {
    service: { createTask, openTask, teamId: 3 },
    deviceId: 'local',
    workspacePath: '/work',
    scopeKey: 'scope-1',
  }
  return { value, createTask, openTask }
}

const handOff = (t: GroupPlanTaskTarget, client: GatewayClient, recorded = []) =>
  handOffPlan({ target: t, client, room, plan, prompt: 'P', title: 'T', recorded })

describe('handing a finalized plan to an agent task', () => {
  afterEach(() => { vi.restoreAllMocks(); localStorage.clear() })

  it('keeps an unknown legacy creation fenced across a UI epoch reset', async () => {
    const t = target()
    t.value.scopeKey = 'stable-legacy-account'
    t.value.legacyScopeKey = JSON.stringify(['local', '/work', 0])
    const oldKey = `kcoder.groupPlanTask.v1:${JSON.stringify(['local', '/work', 8])}:${room.roomId}`
    const foreignKey = `kcoder.groupPlanTask.v1:${JSON.stringify(['local', '/other', 8])}:${room.roomId}`
    const pending = { clientRequestId: 'old-unknown', planVersion: plan.version, planSha256: plan.sha256 }
    localStorage.setItem(oldKey, JSON.stringify(pending))
    localStorage.setItem(foreignKey, JSON.stringify({ ...pending, clientRequestId: 'foreign' }))
    await expect(handOff(t.value, gateway().client)).rejects.toBeInstanceOf(PlanTaskUnconfirmedError)
    expect(t.createTask).not.toHaveBeenCalled()
    expect(readPendingPlanTask(t.value.scopeKey, room.roomId, t.value.legacyScopeKey)).toEqual(pending)
    discardPendingPlanTask(t.value.scopeKey, room.roomId, t.value.legacyScopeKey)
    expect(localStorage.getItem(oldKey)).toBeNull()
    expect(localStorage.getItem(foreignKey)).not.toBeNull()
  })

  it('reconciles the acknowledged legacy task without starting another task', async () => {
    const t = target()
    t.value.scopeKey = 'stable-ack-account'
    t.value.legacyScopeKey = JSON.stringify(['local', '/work', 0])
    const key = `kcoder.groupPlanTask.v1:${JSON.stringify(['local', '/work', 4])}:${room.roomId}`
    localStorage.setItem(key, JSON.stringify({ clientRequestId: 'old-ack', planVersion: plan.version,
      planSha256: plan.sha256, threadId: 'original-task' }))
    const { client, request } = gateway()
    await handOff(t.value, client)
    expect(t.createTask).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledWith('group/plan/toTask', expect.objectContaining({
      clientRequestId: 'old-ack', taskThreadId: 'original-task',
    }), expect.anything())
    expect(t.openTask).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'kcoder:local:original-task' }))
    expect(localStorage.getItem(key)).toBeNull()
  })

  it('does not erase a newer pending identity when an older navigation finishes', async () => {
    const t = target()
    const next = { clientRequestId: 'newer-request', planVersion: plan.version, planSha256: plan.sha256 }
    t.openTask.mockImplementation(async () => {
      localStorage.setItem(`kcoder.groupPlanTask.v1:scope-1:${room.roomId}`, JSON.stringify(next))
    })
    await handOff(t.value, gateway().client)
    expect(readPendingPlanTask('scope-1', room.roomId)).toEqual(next)
  })

  it.each(['denied', 'silently dropped'])('does not create a task when its request identity is %s', async failure => {
    const t = target()
    const { client, request } = gateway()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      if (failure === 'denied') throw new DOMException('Storage full', 'QuotaExceededError')
    })
    await expect(handOff(t.value, client)).rejects.toThrow('GROUP_PLAN_TASK_STORAGE_UNAVAILABLE')
    expect(t.createTask).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
    expect(t.openTask).not.toHaveBeenCalled()
  })

  it('does not replace a pending identity that local storage cannot read', async () => {
    const t = target()
    const { client, request } = gateway()
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage denied', 'SecurityError')
    })
    await expect(handOff(t.value, client)).rejects.toThrow('GROUP_PLAN_TASK_STORAGE_UNAVAILABLE')
    expect(t.createTask).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  })

  it.each(['{incomplete', ''])('preserves malformed pending data instead of creating a duplicate task: %j', async raw => {
    const key = `kcoder.groupPlanTask.v1:scope-1:${room.roomId}`
    localStorage.setItem(key, raw)
    const t = target()
    await expect(handOff(t.value, gateway().client)).rejects.toThrow('GROUP_PLAN_TASK_STORAGE_UNAVAILABLE')
    expect(t.createTask).not.toHaveBeenCalled()
    expect(localStorage.getItem(key)).toBe(raw)
  })

  it('keeps the original creation fenced when saving its acknowledged thread fails', async () => {
    const t = target()
    const { client, request } = gateway()
    const save = Storage.prototype.setItem
    let writes = 0
    const broken = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (++writes === 2) throw new DOMException('Storage full', 'QuotaExceededError')
      save.call(this, key, value)
    })
    await expect(handOff(t.value, client)).rejects.toBeInstanceOf(PlanTaskUnconfirmedError)
    broken.mockRestore()
    const pending = readPendingPlanTask('scope-1', room.roomId)
    expect(pending?.clientRequestId).toBe(t.createTask.mock.calls[0][0].taskId)
    expect(pending?.threadId).toBeUndefined()
    await expect(handOff(t.value, client)).rejects.toBeInstanceOf(PlanTaskUnconfirmedError)
    expect(t.createTask).toHaveBeenCalledOnce()
    expect(request).not.toHaveBeenCalled()
  })

  it('writes the conclusion and each action with its verification into the task', () => {
    const prompt = groupPlanTaskPrompt(
      { charter: { ...room.charter, topic: 'Storage' } },
      {
        version: 2,
        markdown: '# Plan',
        conclusion: 'Restore from the checkpoint.',
        actions: [{ step: 'Restore', verification: 'Health check passes' }],
      },
      labels
    )
    expect(prompt).toContain('Carry out Storage v2')
    expect(prompt).toContain('## Conclusion\nRestore from the checkpoint.')
    expect(prompt).toContain('1. Restore\n   Verify: Health check passes')
    expect(prompt).toContain('## Full plan\n# Plan')
    expect(prompt.endsWith('Stop and ask when unsure.')).toBe(true)
  })

  it('creates one ordinary task, links it to the room and opens it', async () => {
    const t = target()
    const { client, request } = gateway()
    const address = await handOff(t.value, client)
    expect(t.createTask).toHaveBeenCalledTimes(1)
    const created = t.createTask.mock.calls[0][0]
    expect(created).toMatchObject({
      deviceId: 'local',
      workspacePath: '/work',
      runtime: 'kcoder',
      message: 'P',
      teamId: 3,
      modelSelectionMode: 'follow_target_default',
    })
    expect(created.clientMessageId).toBe(`${created.taskId}-plan`)
    expect(request.mock.calls[0][1]).toMatchObject({
      roomId: room.roomId,
      expectedSequence: 40,
      clientRequestId: created.taskId,
      planVersion: 2,
      planSha256: plan.sha256,
      taskThreadId: 'thread-7',
    })
    expect(address).toEqual({
      deviceId: 'local',
      taskId: 'kcoder:local:thread-7',
      workspacePath: '/work',
    })
    expect(t.openTask).toHaveBeenCalledWith(address)
    expect(readPendingPlanTask('scope-1', room.roomId)).toBeNull()
  })

  it('records a created task again without creating another one', async () => {
    const t = target()
    await expect(handOff(t.value, gateway(true).client)).rejects.toThrow('GROUP_CHAT_STALE')
    expect(readPendingPlanTask('scope-1', room.roomId)?.threadId).toBe('thread-7')
    const retry = gateway()
    await handOff(t.value, retry.client)
    expect(t.createTask).toHaveBeenCalledTimes(1)
    expect(retry.request).toHaveBeenCalledTimes(1)
  })

  it('never repeats a task creation whose outcome is unknown', async () => {
    const lost = target({ threadId: 'thread-7', throws: true })
    await expect(handOff(lost.value, gateway().client)).rejects.toBeInstanceOf(
      PlanTaskUnconfirmedError
    )
    const again = target()
    await expect(handOff(again.value, gateway().client)).rejects.toBeInstanceOf(
      PlanTaskUnconfirmedError
    )
    expect(again.createTask).not.toHaveBeenCalled()
  })

  it('treats a hand-off the room already recorded as done', async () => {
    const t = target()
    await expect(handOff(t.value, gateway(true).client)).rejects.toThrow()
    const pending = readPendingPlanTask('scope-1', room.roomId)!
    const { client, request } = gateway()
    const address = await handOffPlan({
      target: t.value,
      client,
      room,
      plan,
      prompt: 'P',
      title: 'T',
      recorded: [
        { clientRequestId: pending.clientRequestId, taskThreadId: 'thread-7', planVersion: 2 },
      ],
    })
    expect(request).not.toHaveBeenCalled()
    expect(address.taskId).toBe('kcoder:local:thread-7')
    expect(t.openTask).toHaveBeenCalledWith(address)
    expect(readPendingPlanTask('scope-1', room.roomId)).toBeNull()
  })

  it('retains the original receipt until task navigation succeeds', async () => {
    const t = target()
    t.openTask.mockRejectedValueOnce(new Error('navigation unavailable'))
    const first = gateway()
    await expect(handOff(t.value, first.client)).rejects.toThrow('navigation unavailable')
    const pending = readPendingPlanTask('scope-1', room.roomId)!
    expect(pending.threadId).toBe('thread-7')
    const retry = gateway()
    await handOffPlan({ target: t.value, client: retry.client, room, plan, prompt: 'P', title: 'T',
      recorded: [{ clientRequestId: pending.clientRequestId, taskThreadId: 'thread-7', planVersion: 2 }],
    })
    expect(t.createTask).toHaveBeenCalledTimes(1)
    expect(first.request).toHaveBeenCalledTimes(1)
    expect(retry.request).not.toHaveBeenCalled()
    expect(t.openTask).toHaveBeenCalledTimes(2)
    expect(readPendingPlanTask('scope-1', room.roomId)).toBeNull()
  })
})

it('delivers a source room plan to the original thread and records that same thread', async () => {
  const t = target()
  const send = vi.fn(async () => ({accepted: true}))
  t.value.service.sendToTask = send
  const {client, request} = gateway()
  const source = {threadId: 'original', messages: 1, sha256: 'a'.repeat(64), transcript: 'first step'}
  await handOffPlan({target:t.value, client, room:{...room,charter:{...room.charter,source}}, plan,
    prompt:'revised plan', title:'revision', recorded:[]})
  expect(send).toHaveBeenCalledWith(expect.objectContaining({address: expect.objectContaining({taskId:'kcoder:local:original'}),message:'revised plan'}))
  expect(t.createTask).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledWith('group/plan/toTask',expect.objectContaining({taskThreadId:'original'}),{signal:undefined})
})
