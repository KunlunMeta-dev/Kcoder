import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { closeRpcAndWait, initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E } from '../../harness/run-context.mjs'
import { fillWizardMembers, openMoreControls, openStudioGroup } from './group-chat-studio-fixture.mjs'

// Member calls carry the room background, so this marker makes every model call fail
// deterministically: the suite proves the meeting starts without depending on a model.
const MARKER = 'forbidden-model-inference'

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-create',
  tier: 'full-integration',
  modelPolicy: 'Model-independent Electron and Native room setup using a bounded local Provider',
}, async context => {
  const model = await startApprovalModelFixture(context, { httpErrorPrompt: MARKER })
  const { binarySha256, page, workbench, workspace } = await openStudioGroup(context, model, {})

  // Creating a room needs only members and a host: no topic, goal, budget or recorder model.
  // Creating waits until the workbench has settled its startup target, so an open
  // draft is never discarded by that change.
  await expect(workbench.getByTestId('group-chat-new')).toBeEnabled({ timeout: 30000 })
  await workbench.getByTestId('group-chat-new').click()
  const wizard = page.getByTestId('group-chat-create')
  await expect(wizard).toBeVisible()
  await expect(wizard.getByLabel(/^(Topic|主题)$/)).toHaveCount(0)
  try {
    await fillWizardMembers(wizard, ['Architect', 'Reviewer'], { limits: null })
  } catch (failure) {
    // Retain the actual choices before cleanup when the owned fixture model is absent.
    await context.writeArtifactJsonInternal('group-model-options-observation.json', {
      pageText: await page.locator('body').innerText({ timeout: 1000 }).catch(() => 'unavailable'),
      // Which target part changed each time the group page was replaced (counts only).
      scopeChanges: await page.getByTestId('group-chat-workspace').getAttribute('data-scope-changes', { timeout: 1000 }).catch(() => 'unavailable'),
      choices: await wizard.getByRole('combobox').evaluateAll(elements => elements.map(element => ({
        label: element.getAttribute('aria-label'),
        options: Array.from(element.options ?? []).map(option => ({ value: option.value, label: option.label })),
      }))).catch(() => []),
    })
    throw failure
  }
  const createStarted = Date.now()
  let creationDeadlineFailure = null
  await wizard.getByRole('button', { name: /^(Create group|创建群聊)$/ }).click()
  try {
    await expect(wizard).toBeHidden()
  } catch (failure) {
    creationDeadlineFailure = failure
    await context.writeArtifactJsonInternal('group-create-deadline.json', { originalDeadlineMs: 5000 })
    // Observe the submitted request once, without another click. The original
    // deadline still fails this run after the independent attachment/UI checks.
    await expect(wizard).toBeHidden({ timeout: 20000 })
  }
  await context.writeArtifactJsonInternal('group-create-timing.json', { elapsedMs: Date.now() - createStarted })

  const untitled = /^(Untitled group chat|未设主题)$/
  await expect(workbench.getByRole('button', { name: untitled })).toBeVisible()
  await page.reload({ waitUntil: 'domcontentloaded' })
  await workbench.getByRole('button', { name: untitled }).click({ timeout: 30000 })
  const room = workbench.getByTestId('group-chat-room')
  await expect(room.getByRole('heading', { name: untitled })).toBeVisible()
  const welcomeAvatars = room.getByTestId('group-chat-welcome').locator('.group-member-avatar')
  await expect(welcomeAvatars.filter({ hasText: /^A$/ })).toHaveCount(1)
  await expect(welcomeAvatars.filter({ hasText: /^R$/ }).first()).toBeVisible()
  // The recorder from the template is a confirmed room member beside the deliberating
  // members, and the first member hosts.
  await openMoreControls(room)
  const members = room.getByTestId('group-chat-more').getByRole('listitem')
  await expect(members.filter({ has: page.getByText(/ · (Recorder|记录员)$/) })).toHaveCount(1)
  const host = members.filter({ has: page.getByText(/ · (Arbiter|裁决成员)$/) })
  await expect(host).toHaveCount(1)
  await expect(host.getByText('Architect', { exact: true })).toBeVisible()
  await expect(host.locator('.group-member-avatar')).toHaveText('A')
  await room.getByTestId('group-chat-more').evaluate(details => {
    const facts = []
    for (const [target, capture] of [[document, true], [details, false], [document, false]]) {
      target.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return
        facts.push({ stage: target === details ? 'details' : capture ? 'capture' : 'document',
          prevented: event.defaultPrevented,
          activeDialog: document.activeElement?.closest('[role="dialog"]')?.getAttribute('data-testid') ?? null })
        details.dataset.escapeObservation = JSON.stringify(facts)
      }, { capture, once: true })
    }
  })
  await page.keyboard.press('Escape')
  if (await room.getByTestId('group-chat-more').getAttribute('open') !== null) {
    await context.writeArtifactJsonInternal('group-more-dismiss-failure.json', await room.getByTestId('group-chat-more').evaluate(details => ({
      escape: JSON.parse(details.dataset.escapeObservation || '[]'),
      directChild: details.parentElement?.querySelector(':scope > details') === details,
      assets: [...document.querySelectorAll('script[src]')].map(script => new URL(script.src).pathname),
    })))
  }
  await expect(room.getByTestId('group-chat-more')).not.toHaveAttribute('open', '')
  await expect(room.getByTestId('group-composer-add')).toBeEnabled()
  assert.equal(model.requests.length, 0, 'creating a room calls no model')

  // Ordinary text is a chat draft. Starting a formal meeting asks for its own agenda.
  const topic = 'Verify the blank room setup'
  const composer = room.getByTestId('group-chat-topic-composer')
  await composer.getByRole('textbox').fill('Keep this ordinary chat draft separate')
  await expect(room.getByTestId('group-chat-more')).not.toHaveAttribute('open', '')
  // Files come from the add button and from a drop; both upload into the workspace and go
  // into the charter with the topic.
  await composer.getByTestId('group-chat-attachment-input').setInputFiles({
    name: 'picked.md', mimeType: 'text/markdown', buffer: Buffer.from('Picked material\n'),
  })
  const dropped = await page.evaluateHandle(() => {
    const transfer = new DataTransfer()
    transfer.items.add(new File(['Dropped material\n'], 'dropped.md', { type: 'text/markdown' }))
    return transfer
  })
  await composer.dispatchEvent('drop', { dataTransfer: dropped })
  const files = composer.getByRole('list', { name: /^(Files to send|待发送的文件)$/ }).getByRole('listitem')
  await expect(files).toHaveCount(2)
  try {
    for (const name of ['picked.md', 'dropped.md']) {
      await expect(files.filter({ has: page.getByTitle(name, { exact: true }) })).toHaveText(name, { timeout: 30000 })
    }
  } catch (failure) {
    await context.writeArtifactJson('group-attachment-failure.json', {
      files: await files.allTextContents(),
      scopeChanges: await workbench.getAttribute('data-scope-changes'),
      roomVisible: await room.count(),
      roomWorkspace: workspace,
      uploadedNames: await readdir(join(workspace, 'group-attachments')).catch(() => []),
      pageText: await workbench.innerText({ timeout: 2000 }).catch(() => 'unavailable'),
    })
    await page.screenshot({ path: context.pathInArtifacts('group-attachment-failure.png') })
    throw failure
  }
  await composer.getByTestId('group-composer-add').click()
  await page.getByTestId('group-composer-start-meeting').click()
  const agenda = page.getByTestId('group-meeting-agenda')
  await expect(agenda.getByRole('textbox')).toHaveValue('')
  await expect(agenda.getByRole('button', { name: /^(Start meeting|发起会议)$/ })).toBeDisabled()
  await agenda.getByRole('textbox').fill(`${topic}\nBackground ${MARKER}`)
  await agenda.getByRole('button', { name: /^(Start meeting|发起会议)$/ }).click()
  await expect(room.getByRole('heading', { name: topic })).toBeVisible({ timeout: 30000 })
  await expect(room.getByText(/^(Proposals|提案)$/).first()).toBeVisible({ timeout: 30000 })
  await expect(composer).toHaveCount(0)
  // The room button can also announce a recovery action once the model fails.
  await expect(workbench.getByRole('button').filter({ has: page.getByText(topic, { exact: true }) }))
    .toBeVisible({ timeout: 30000 })
  await expect(room.getByTestId('group-chat-minutes').getByTestId('group-chat-direction')).toHaveText(topic)
  const directoryEntries = (await readdir(join(workspace, 'group-attachments'))).sort()
  await context.writeArtifactJsonInternal('group-attachment-directory.json', { names: directoryEntries })
  // Workspace writes retain one lock anchor so concurrent writers lock the same identity.
  const uploaded = directoryEntries.filter(name => name !== '.kcoder-workspace-write.lock')
  assert.equal(uploaded.length, 2, 'both attachments are workspace files')
  const pickedFile = uploaded.find(name => /^[0-9a-f]{8}-picked\.md$/.test(name))
  const droppedFile = uploaded.find(name => /^[0-9a-f]{8}-dropped\.md$/.test(name))
  assert.ok(pickedFile && droppedFile, 'both named files are persisted independently of their generated prefixes')
  assert.equal(await readFile(join(workspace, 'group-attachments', pickedFile), 'utf8'), 'Picked material\n')
  assert.equal(await readFile(join(workspace, 'group-attachments', droppedFile), 'utf8'), 'Dropped material\n')
  await openMoreControls(room)
  await room.getByRole('button', { name: /^(Edit charter|编辑章程)$/ }).click()
  const editor = page.getByTestId('group-chat-charter-editor')
  await expect(editor.getByRole('textbox', { name: /^(Workspace file paths|工作区文件路径)/ }))
    .toHaveValue([pickedFile, droppedFile].map(name => `group-attachments/${name}`).join('\n'))
  await editor.getByRole('button', { name: /^(Close|关闭)$/ }).click()
  await expect(editor).toBeHidden()

  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByTestId('group-chat-button').or(workbench).first().waitFor({ state: 'visible', timeout: 30000 })
  if (!await workbench.isVisible()) await page.getByTestId('group-chat-button').click()
  const restored = workbench.getByRole('button').filter({ has: page.getByText(topic, { exact: true }) })
  try {
    await expect(restored).toBeVisible({ timeout: 30000 })
  } catch (error) {
    await context.writeArtifactJsonInternal('group-restored-room.json', {
      visible: await page.locator('body').ariaSnapshot(),
      scopeChanges: await workbench.getAttribute('data-scope-changes').catch(() => null),
    })
    throw error
  }
  await restored.click()
  await expect(workbench.getByRole('heading', { name: topic })).toBeVisible()
  // Exercise the exact Native error-data contract now consumed by the dialog.
  // This runs after the original creation deadline and cannot warm that gate.
  const origin = new URL(page.url()).origin
  const validation = await openPageGatewayRpc(context, page,
    { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'invalid-draft-observer')
  const validated = await initializeRpc(validation, 'invalid-draft-observer', {
    integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true, groupChatListV1: true,
  })
  assert.equal(validated.capabilities.experimental.groupChatListV1, true)
  await assert.rejects(validation.request('group/create', {
    clientRequestId: 'owned-invalid-model-draft',
    draft: { charter: { topic: '', goal: '' }, author: 0, language: 'en', budget: {}, members: [
      { displayName: 'Host', provider: 'fixture', model: 'group-fixture', workMode: 'kcoder' },
      { displayName: 'Unavailable', provider: 'fixture', model: 'owned-unconfigured-model', workMode: 'kcoder' },
    ] },
  }), /GROUP_CHAT_INVALID_DRAFT/)
  const rejected = validation.messages().find(message => message.error?.message === 'GROUP_CHAT_INVALID_DRAFT')
  assert.equal(rejected?.error.code, -32602)
  assert.ok(rejected.error.data.errors.some(issue => issue.code === 'GROUP_CHAT_MODEL_UNAVAILABLE' && issue.memberIndex === 1))
  assert.equal((await validation.request('group/list')).rooms.length, 1, 'an invalid draft creates no room')
  await closeRpcAndWait(validation)
  const result = { binarySha256, actualElectron: true, createdWithMembersAndHostOnly: true,
    topicGivenInRoom: true, startedFromComposer: true, listShowsCurrentTopic: true,
    attachmentsByButtonAndDrop: true, advancedControlsDismissed: true, nativeValidationData: true,
    initialCreationDeadlineMet: creationDeadlineFailure === null,
    modelCallsBeforeTopic: 0 }
  await context.writeArtifactJsonInternal('group-create-functional-observation.json', result)
  if (creationDeadlineFailure) throw creationDeadlineFailure
  return result
})
