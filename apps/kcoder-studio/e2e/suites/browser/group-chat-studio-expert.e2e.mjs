import assert from 'node:assert/strict'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, fillWizardMembers, groupProviderScript, openStudioGroup, setRoomCharter } from './group-chat-studio-fixture.mjs'

const INSTRUCTIONS = 'OWNED_GROUP_EXPERT_VERSION_INSTRUCTIONS'

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-expert',
  tier: 'full-integration',
  modelPolicy: 'Owned Linux Electron, Native Office versions and a bounded loopback Provider',
}, async context => {
  const requests = []
  const model = await startApprovalModelFixture(context, {
    responseSteps: groupProviderScript(({ body, memberRequestNumber }) => {
      assert.ok(memberRequestNumber <= 2)
      requests.push({
        expert: JSON.stringify(body.messages).includes(INSTRUCTIONS),
        tools: body.tools.map(tool => tool.function.name).sort(),
      })
      return [{ ready: () => false }]
    }).steps,
  })
  const { binarySha256, page, workbench } = await openStudioGroup(context, model, {}, { officeEnabled: true })
  const baseUrl = new URL(page.url()).origin
  const origin = { baseUrl, wsUrl: baseUrl.replace(/^http/, 'ws') }
  const rpc = await openPageGatewayRpc(context, page, origin, 'group-expert-owner')
  const initialize = {
    integrationScopeV1: true, officeWorkspaceV1: true, agentDefinitionManagementV1: true,
    groupChatSetupV1: true, groupChatRuntimeV1: true,
  }
  const capability = 'groupChatPersonalExpertV1'
  const negotiated = await initializeRpc(rpc, 'group-expert-owner', { ...initialize, [capability]: true })
  assert.equal(negotiated.capabilities.experimental[capability], true)
  const legacy = await openPageGatewayRpc(context, page, origin, 'group-expert-legacy-peer')
  const old = await initializeRpc(legacy, 'group-expert-legacy-peer', initialize)
  assert.notEqual(old.capabilities.experimental[capability], true)

  const scope = await rpc.request('agentDefinitions/scope/read', {})
  const office = async (method, payload, operationId, expectedRevision) => {
    const reply = await rpc.request(`integrations/${method}`, {
      contractVersion: 'parallel-v1', requestId: operationId, scope, payload, operationId, timeoutMs: 30000,
      ...(expectedRevision === undefined ? {} : { expectedRevision: String(expectedRevision) }),
    })
    assert.equal(reply.status, 'completed', JSON.stringify(reply.error))
    return reply.result
  }
  const definition = {
    schemaVersion: 1, id: 'personal.studio-group-reviewer', scope: 'personal', title: 'Owned group reviewer',
    description: 'Scoped group proposal review', language: 'en', inputSchema: { type: 'object' },
    instructions: INSTRUCTIONS, modelSelection: { kind: 'explicit', provider: 'fixture', model: 'group-fixture' },
    allowedTools: ['read', 'bash'], outputKinds: ['document'], acceptanceCriteria: ['Review'], externalSend: 'deny',
  }
  const { draft } = await office('assistant/saveDraft', { definition }, 'owned-group-expert-draft')
  const { saved } = await office('assistant/saveVersion', { id: definition.id, version: '1.0' },
    'owned-group-expert-version', draft.revision)
  const { draft: incompatible } = await office('assistant/saveDraft', {
    definition: { ...definition, modelSelection: { kind: 'inherit_current' } },
  }, 'owned-group-expert-incompatible-draft', draft.revision)
  await office('assistant/saveVersion', { id: definition.id, version: '2.0' },
    'owned-group-expert-incompatible-version', incompatible.revision)

  const open = workbench.getByTestId('group-chat-new')
  await expect(open).toBeEnabled({ timeout: 30000 })
  await open.click()
  const wizard = page.getByTestId('group-chat-create')
  await fillWizardMembers(wizard, ['Expert', 'Ordinary reviewer'])
  const member = index => wizard.getByRole('group', { name: new RegExp(`^(?:Member |群员)${index}$`) })
  // Work modes and experts live in each member's advanced settings, named after the member.
  const expert = wizard.locator('details[open] p').filter({ hasText: /^Expert$/ }).locator('..')
  const selector = expert.getByRole('button', { name: /^(Choose personal expert|选择个人专家)$/ })
  await selector.focus()
  await selector.press('Enter')
  await expert.getByTestId('expert-task-expert-select').selectOption({ value: `expert:${definition.id}` })
  const versions = expert.getByTestId('expert-task-version-select')
  await versions.selectOption('1.0')
  await expect(versions.locator('option[value="2.0"]')).toHaveCount(0)
  await expert.getByRole('button', { name: /^(Use this expert|使用此专家)$/ }).press('Enter')
  await expect(selector).toBeFocused()
  await expect(member(1).getByRole('combobox', { name: /^(Model|模型)$/ })).toHaveValue(JSON.stringify(['fixture', 'group-fixture']))
  await wizard.getByRole('button', { name: /^(Create group|创建群聊)$/ }).click()
  await expect(wizard).toBeHidden()

  const room = workbench.getByTestId('group-chat-room')
  await setRoomCharter(page, room, { topic: 'Owned expert room', goal: 'Verify a pinned personal expert' })
  const roomId = await room.getAttribute('data-room-id')
  assert.ok(roomId)
  const read = await rpc.request('group/read', { roomId, limit: 1 })
  const memberRef = read.room.members[0].profile.expert.definition
  assert.deepEqual(memberRef, { id: definition.id, version: saved.version, definitionSha256: saved.definitionSha256 })
  assert.equal(JSON.stringify(read).includes(INSTRUCTIONS), false)
  // The recorder is appended after the deliberating members and never carries an expert.
  const recorder = read.room.members.at(-1).profile
  assert.equal(recorder.role, 'recorder')
  assert.ok(!recorder.expert)
  await startConfiguredMeeting(room)
  await waitFor(() => requests.length === 2, 12000, 'both members reached the loopback Provider')
  const experts = requests.filter(request => request.expert)
  assert.equal(experts.length, 1)
  assert.deepEqual(experts[0].tools, ['ReportWorkPlan', 'SubmitProposal', 'read'])
  await room.getByRole('button', { name: /^(Pause|暂停)$/ }).click()
  return { binarySha256, actualElectron: true, pinnedVersion: true, scopedNegotiation: true,
    explicitModel: true, keyboardFocus: true, incompatibleVersionHidden: true, isolatedInstructions: true,
    offlineProviderCalls: requests.length }
})
