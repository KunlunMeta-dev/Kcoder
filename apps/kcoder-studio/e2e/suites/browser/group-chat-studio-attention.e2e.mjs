import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { requireExecutable, runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, createStudioGroup, groupProviderScript, openMoreControls } from './group-chat-studio-fixture.mjs'

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-attention',
  tier: 'full-integration',
  modelPolicy: 'Owned Electron, private D-Bus notification service, and bounded loopback Provider',
}, async context => {
  const dbus = await requireExecutable('/usr/bin/dbus-daemon', 'private desktop session bus')
  const python = await requireExecutable('/usr/bin/python3', 'private notification service')
  const address = `unix:abstract=kcoder-notice-${randomUUID()}`
  const desktopEnv = { DBUS_SESSION_BUS_ADDRESS: address }
  const daemon = context.spawnOwned('group-attention-bus', dbus, [
    '--session', '--nofork', '--print-address=1', `--address=${address}`,
  ], { env: context.isolatedEnvironment() })
  let stdout = ''
  daemon.stdout.on('data', chunk => { stdout += chunk.toString() })
  await waitFor(() => stdout.includes(address), 5000, 'the owned session bus')
  const report = context.pathInState('notice.json')
  const ready = context.pathInState('notice-ready')
  const service = fileURLToPath(new URL('../../fixtures/group-attention/notification-service.py', import.meta.url))
  context.spawnOwned('group-attention-service', python, ['-B', service, report, ready], {
    env: context.isolatedEnvironment(desktopEnv),
  })
  await waitFor(() => readFile(ready, 'utf8').then(value => value === 'ready\n', () => false), 5000, 'the owned desktop notification service')

  let release = false
  let ballotRequests = 0
  // Recorder summaries, minutes and consultation answers get scripted replies beside the members' script.
  const script = groupProviderScript(({ body, requestNumber, memberRequestNumber }) => {
    assert.ok(memberRequestNumber <= 14)
    const tools = body.tools.map(tool => tool.function.name)
    const data = body.messages.flatMap(message => {
      const blocks = Array.isArray(message.content) ? message.content.map(block => block.text) : [message.content]
      return blocks.flatMap(text => {
        if (typeof text !== 'string') return []
        try { return [JSON.parse(text)] } catch { return [] }
      })
    })
    let name = 'PassTurn'
    let args = {}
    let gate = []
    if (tools.includes('SubmitProposal')) {
      name = 'SubmitProposal'
      args = { title: 'Owned proposal', summary: 'Check the notification', markdown: 'Review this choice.', assumptions: [], risks: [] }
    } else if (tools.includes('SubmitReview')) {
      name = 'SubmitReview'
      const alias = data.find(item => item.kind === 'assignment')?.yourAlias
      const proposals = data.filter(item => item.kind === 'proposal' && item.speaker !== alias)
      assert.equal(proposals.length, 1)
      args = { reviews: [{ proposal: proposals[0].label, strengths: ['Bounded verification'] }] }
    } else if (tools.includes('ProposeDecisions')) {
      name = 'ProposeDecisions'
      args = { decisions: [{ question: 'Which option?', options: [{ label: 'One' }, { label: 'Two' }] }], agreed: [] }
    } else if (tools.includes('SubmitBallot')) {
      const decisions = data.filter(item => item.kind === 'decision').map(item => item.decision.draft)
      assert.equal(decisions.length, 1)
      const [decision] = decisions
      const ranking = decision.options.map(option => option.optionId)
      if (ballotRequests++ > 0) {
        ranking.reverse()
        gate = [{ ready: () => release }]
      }
      name = 'SubmitBallot'
      args = { votes: [{ decision: decision.decisionId, ranking, abstain: false, reason: 'Test the tied decision notice' }] }
    }
    assert.ok(tools.includes(name))
    return [
      ...gate,
      { delta: { role: 'assistant', tool_calls: [{ index: 0, id: `notice-${requestNumber}`,
        type: 'function', function: { name, arguments: JSON.stringify(args) } }] } },
      { finishReason: 'tool_calls' },
    ]
  })
  const model = await startApprovalModelFixture(context, {
    responseSteps: script.steps,
  })
  const { binarySha256, page, workbench } = await createStudioGroup(context, model, {
    topic: 'Owned group decision notice',
    groupSettings: { quiet_countdown_secs: 20 },
    desktopEnv,
  })
  await page.evaluate(() => {
    const key = 'kcoder-studio:app-preferences'
    const current = JSON.parse(localStorage.getItem(key) || '{}')
    localStorage.setItem(key, JSON.stringify({ ...current, taskCompletionNotificationsEnabled: true }))
  })
  const room = workbench.getByTestId('group-chat-room')
  await startConfiguredMeeting(room, { manual: true })
  await expect(room).toHaveAttribute('data-phase', 'discussing', { timeout: 20000 })
  await expect(room.getByRole('button', { name: /^(Continue discussion|继续讨论)$/ })).toBeVisible({ timeout: 12000 })
  await openMoreControls(room)
  await room.getByRole('button', { name: /^(Next step|下一步)$/ }).click()
  await expect(room).toHaveAttribute('data-phase', 'voting', { timeout: 20000 })
  await waitFor(() => ballotRequests === 2, 10000, 'the last in-flight Native ballot')
  await page.evaluate(() => window.kcoderDesktopHost.hideToTray())
  // Electron's background-throttling configuration can keep DOM visibility active.
  // The host uses the actual native window visibility and focus for delivery.
  release = true
  await expect(room.getByTestId('group-chat-attention-open')).toHaveCount(1)
  let notice
  try {
    notice = await waitFor(() => readFile(report, 'utf8').then(JSON.parse, () => null), 10000, 'the OS notification on the owned bus')
  } catch (error) {
    const diagnostics = await page.evaluate(async () => {
      const preferences = JSON.parse(localStorage.getItem('kcoder-studio:app-preferences') || '{}')
      const visibility = document.visibilityState
      const focused = document.hasFocus()
      // This probe is only made after the actual product notice has failed.
      const bridgeProbe = await window.kcoderDesktopHost.notifyGroupAttention('resolve', 'en').catch(() => 'rejected')
      return { preferenceEnabled: preferences.taskCompletionNotificationsEnabled === true, visibility, focused, bridgeProbe }
    })
    await context.writeArtifactJsonInternal('attention-failure.json', diagnostics)
    throw error
  }
  assert.deepEqual(notice, { count: 1, fixedTitle: true, resolveDecisionMessage: true })
  return { binarySha256, actualElectron: true, actualDesktopNotice: true,
    fixedMessage: true, decisionAwaitingUser: true, offlineProviderCalls: model.requests.length }
})
