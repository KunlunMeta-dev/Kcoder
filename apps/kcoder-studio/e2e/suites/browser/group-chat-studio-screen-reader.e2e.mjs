import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { openStudioGroup } from './group-chat-studio-fixture.mjs'

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-screen-reader',
  tier: 'manual-live',
  modelPolicy: 'Actual Electron, external Linux screen reader and ordinary account with no model inference',
}, async context => {
  const trace = process.env.KCODER_E2E_ORCA_DEBUG_LOG
  assert.ok(trace, 'UNMET_PREREQUISITE: actual Orca output from the owned desktop session required')
  const model = await startApprovalModelFixture(context, { httpErrorPrompt: 'forbidden-model-inference' })
  const { binarySha256, page, workbench, navigation } = await openStudioGroup(context, model)
  const lines = () => readFile(trace, 'utf8').then(text => text.split('\n')).catch(() => [])
  const announce = async (after, name, label) => {
    const line = await waitFor(async () => (await lines()).slice(after).find(item => item.includes('SPEECH OUTPUT:') && name.test(item)),
      10000, `Orca announcement for ${label}`)
    return line.match(name)?.[0] ?? label
  }

  const trigger = workbench.getByTestId('group-chat-new')
  // Creating waits until the workbench has settled its startup target.
  await expect(trigger).toBeEnabled({ timeout: 30000 })
  await page.bringToFront()
  await navigation.focus()
  await expect(navigation).toBeFocused()
  const beforeTrigger = (await lines()).length
  await trigger.focus()
  await expect(trigger).toBeFocused()
  const triggerText = await announce(beforeTrigger, /New group|新建群聊/i, 'new group button')
  const beforeTopic = (await lines()).length
  await page.keyboard.press('Enter')
  const wizard = page.getByTestId('group-chat-create')
  await expect(wizard).toBeVisible()

  const topic = wizard.getByRole('textbox', { name: /^(Topic|主题)$/ })
  await topic.focus()
  await expect(topic).toBeFocused()
  const topicText = await announce(beforeTopic, /Topic|主题/i, 'topic textbox')
  const beforeGoal = (await lines()).length
  await page.keyboard.press('Tab')
  await expect(wizard.getByRole('textbox', { name: /^(Goal|目标)$/ })).toBeFocused()
  const goalText = await announce(beforeGoal, /Goal|目标/i, 'goal textbox')
  await page.keyboard.press('Escape')
  await expect(wizard).toBeHidden()
  await expect(trigger).toBeFocused()
  assert.equal(model.requests.length, 0)
  return { binarySha256, actualElectron: true, actualOrcaUtterances: [triggerText, topicText, goalText],
    keyboardFocusReturned: true, offlineProviderCalls: 0 }
})
