import assert from 'node:assert/strict'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { capturePageGatewayRpc, closeRpcAndWait, initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { observeQuiescentIdle } from '../../harness/quiescent-idle.mjs'
import { groupRoomFixtureDraft } from '../../harness/group-room-draft.mjs'
import { isContract } from '../../../shared/generated/validator.mjs'
import { fillWizardMembers, openStudioGroup } from './group-chat-studio-fixture.mjs'
import { sourceContextResponses, verifySourceContextConsumers } from './group-chat-studio-source-context.mjs'

const PROMPT = 'Owned source conversation: compare the journal and snapshot storage.'
const REPLY = 'Owned source reply: preserve the journal before choosing the snapshot store.'
const sourceObservationCapabilities = {
  integrationScopeV1: true, taskSourcesV1: true, threadRuntimeHandoffV1: true,
  interactionBindingV1: true, threadCreationReceiptsV1: true, gatewaySharedThreadsV1: true,
}

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-from-conversation',
  tier: 'full-integration',
  modelPolicy: 'Model-independent actual Electron/Native source-conversation UI, stable snapshot and member/host request context',
}, async context => {
  const sourceRequests = { ordinaryRequests: 0, meeting: [], errors: [] }
  const script = sourceContextResponses(PROMPT, REPLY, sourceRequests)
  const model = await startApprovalModelFixture(context, {
    usage: { prompt_tokens: 256, completion_tokens: 128, total_tokens: 384 }, responseSteps: script.steps,
  })
  context.addCleanup('retain owned source request context coverage', () => context.writeArtifactJsonInternal('source-model-requests.json', {
    ...sourceRequests, calls: model.requests.length, outcomes: model.requestOutcomes,
  }))
  const { binarySha256, page, workspace, observeNativeIdle } = await openStudioGroup(context, model, {
    quiet_countdown_secs: 1, bid_window_secs: 60,
  })
  const channel = await page.context().newCDPSession(page)
  const pending = new Map()
  const observationStartedAtMs = Date.now()
  const deviceCommands = new Set(['home_dir', 'ls_dirs', 'ls_skills', 'workspace_tree',
    'workspace_read_text_file', 'workspace_read_file_chunk', 'git_is_worktree', 'git_branch',
    'git_status_porcelain', 'git_remote_url', 'git_branch_list'])
  const calls = []
  let closedPending = 0
  let creationRequestId = null
  let sourceTurnCompleted = false
  let requestActivity = 0
  let lastRequestAt = 0
  let agentListRequests = 0
  context.addCleanup('record owned source RPC timings', async () => {
    await context.writeArtifactJsonInternal('source-rpc-timings.json', {
      observationStartedAtMs, calls, closedPending,
      pending: [...pending.values()].map(({ method, at }) => ({ method, ageMs: Date.now() - at })),
    })
    await channel.detach()
  })
  // Observe bounded timing and receipt/capability facts, never bodies or identities.
  for (const [event, sent] of [['Network.webSocketFrameSent', true], ['Network.webSocketFrameReceived', false]]) {
    channel.on(event, ({ requestId, response }) => {
      let message
      try { message = JSON.parse(response.payloadData) } catch { return }
      // This owned profile has one ordinary turn; observe completion before sampling idle.
      if (!sent && message.method === 'turn/completed') sourceTurnCompleted = true
      if (message.id === undefined) return
      if (sent && typeof message.method === 'string') {
        requestActivity++
        lastRequestAt = performance.now()
        if (message.method === 'agent/list') agentListRequests++
      }
      const key = `${requestId}:${message.id}`
      if (sent && typeof message.method === 'string' && pending.size < 128) {
        if (message.method === 'thread/start' && typeof message.params?.clientRequestId === 'string')
          creationRequestId = message.params.clientRequestId
        const deviceCommand = message.method === 'device/execute' && deviceCommands.has(message.params?.command_key)
          ? message.params.command_key : undefined
        pending.set(key, { socket: requestId, method: message.method, deviceCommand, at: Date.now() })
      } else if (!sent && pending.has(key)) {
        const call = pending.get(key)
        pending.delete(key)
        const facts = call.method === 'initialize' ? {
          threadResume: message.result?.capabilities?.threadResume === true,
          creationReceipts: message.result?.capabilities?.experimental?.threadCreationReceiptsV1 === true,
          sourceConversation: message.result?.capabilities?.experimental?.groupChatSourceConversationV1 === true,
        } : call.method === 'thread/creation/read' ? {
          hasReceipt: Boolean(message.result?.receipt),
          ready: message.result?.receipt?.status === 'ready',
          matchesThread: message.result?.receipt?.threadId === message.result?.receipt?.thread?.id,
        } : {}
        if (calls.length < 128) calls.push({ method: call.method, deviceCommand: call.deviceCommand,
          startedAtMs: call.at - observationStartedAtMs, elapsedMs: Date.now() - call.at,
          errorCode: message.error?.code ?? null, ...facts })
      }
    })
  }
  channel.on('Network.webSocketClosed', ({ requestId }) => {
    for (const [key, call] of pending) {
      if (call.socket !== requestId) continue
      pending.delete(key)
      closedPending++
      if (calls.length < 128) calls.push({ method: call.method, startedAtMs: call.at - observationStartedAtMs,
        elapsedMs: Date.now() - call.at, outcome: 'transport_closed' })
    }
  })
  // CDP may retire a document without reporting each old WebSocket as closed.
  // A full main-frame replacement ends its requests; same-document navigation
  // deliberately keeps them pending because its sockets are still live.
  channel.on('Page.frameNavigated', ({ frame }) => {
    if (frame.parentId) return
    for (const call of pending.values()) {
      closedPending++
      if (calls.length < 128) calls.push({ method: call.method, startedAtMs: call.at - observationStartedAtMs,
        elapsedMs: Date.now() - call.at, outcome: 'document_replaced' })
    }
    pending.clear()
  })
  await channel.send('Network.enable')
  await channel.send('Page.enable')
  const pageErrors = []
  const workspaceFailures = []
  const observeWorkspaceFailure = message => {
    const text = message.text()
    if (text.startsWith('[KCoder] 无法读取 目标 的工作区注册表') && workspaceFailures.length < 8)
      workspaceFailures.push(text.slice(0, 1000))
  }
  page.on('console', observeWorkspaceFailure)
  context.addCleanup('detach source workspace diagnostics', () => page.off('console', observeWorkspaceFailure))
  const observePageError = error => {
    if (pageErrors.length < 20) pageErrors.push(error.message.slice(0, 1000))
  }
  page.on('pageerror', observePageError)
  const origin = new URL(page.url()).origin
  await page.goto(origin, { waitUntil: 'domcontentloaded' })
  // The isolated desktop was launched with one project. Use its actual sidebar entry.
  const project = page.getByTestId('project-item')
  await expect(project).toHaveCount(1, { timeout: 60000 })
  await expect(project).toBeVisible({ timeout: 60000 })
  await project.hover()
  await project.getByTestId('project-new-conversation-button').click()
  const composer = page.getByTestId('chat-message-input')
  await expect(composer).toHaveAttribute('contenteditable', 'true', { timeout: 30000 })
  await composer.click()
  await page.keyboard.insertText(PROMPT)
  await expect(page.getByTestId('send-message-button')).toBeEnabled({ timeout: 30000 })
  await page.getByTestId('send-message-button').click()
  let sourceDeadlineFailure = null
  try {
    await expect(page.getByTestId('message-assistant').filter({ hasText: REPLY }).last()).toBeVisible({ timeout: 60000 })
  } catch (failure) {
    sourceDeadlineFailure = failure
    // Capture the owned page before cleanup; do not hide the original timeout or
    // persist model request bodies, transport credentials or full URLs.
    if (observeNativeIdle) {
      try {
        await context.writeArtifactJsonInternal('source-native-counters-after-timeout.json', await observeNativeIdle())
      } catch (error) {
        await context.writeArtifactJsonInternal('source-native-counters-after-timeout.json', { unavailable: error.message })
      }
    }
    try {
      let native = null
      const failedTaskId = new URL(page.url()).searchParams.get('taskId')
      if (!failedTaskId && creationRequestId) {
        let diagnostic
        try {
          diagnostic = await openPageGatewayRpc(context, page,
            { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'source-receipt-diagnostics')
          const initialized = await initializeRpc(diagnostic, 'source-receipt-diagnostics', sourceObservationCapabilities)
          const { receipt } = await diagnostic.request('thread/creation/read', { clientRequestId: creationRequestId }, 5000)
          native = { creationReceipts: initialized.capabilities.experimental.threadCreationReceiptsV1 === true,
            hasReceipt: Boolean(receipt), ready: receipt?.status === 'ready',
            matchesThread: receipt?.threadId === receipt?.thread?.id }
        } catch (error) { native = { receiptReadError: error.message } }
        finally { if (diagnostic) await closeRpcAndWait(diagnostic) }
      }
      if (failedTaskId?.startsWith('kcoder:local:')) {
        try {
          const diagnostic = await openPageGatewayRpc(context, page,
            { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'source-turn-diagnostics')
          await initializeRpc(diagnostic, 'source-turn-diagnostics', sourceObservationCapabilities)
          const result = await diagnostic.request('thread/read', {
            threadId: failedTaskId.slice('kcoder:local:'.length), limit: 8,
          }, 5000)
          native = { thread: result.thread, messages: result.messages.map(message => ({
            role: message.role, status: message.status, error: message.error,
            errorType: message.errorType,
          })) }
          await closeRpcAndWait(diagnostic)
        } catch (error) { native = { readError: error.message } }
      }
      await context.writeArtifactJson('source-conversation-failure.json', {
        phase: 'ordinary-source-reply',
        pathname: new URL(page.url()).pathname,
        hasTaskId: Boolean(new URL(page.url()).searchParams.get('taskId')),
        taskIdPrefix: failedTaskId?.split(':').slice(0, 3).join(':') ?? null,
        modelRequests: model.requests.length,
        userMessages: await page.getByTestId('message-user').count(),
        assistantMessages: await page.getByTestId('message-assistant').count(),
        pageErrors,
        native,
        pageText: await page.locator('body').innerText({ timeout: 1000 }).catch(() => 'unavailable'),
        dialogText: await page.getByRole('dialog').allTextContents().catch(() => []),
      })
      await page.screenshot({ path: context.pathInArtifacts('source-conversation-failure.png'), timeout: 5000 })
    } catch (artifactFailure) {
      console.error(context.redactText(`Source conversation diagnostics failed: ${artifactFailure.message}`))
    }
    // Keep the original 60 s failure. A bounded read-only observation of this
    // same accepted turn can still verify the source snapshot; never send again.
    try {
      await expect(page.getByTestId('message-assistant').filter({ hasText: REPLY }).last()).toBeVisible({ timeout: 30000 })
    } catch { throw failure }
  } finally {
    page.off('pageerror', observePageError)
  }
  let idleObservation = null
  let quiescenceFailure = null
  let creationDeadlineFailure = null
  if (process.platform === 'win32') {
    assert.equal(typeof observeNativeIdle, 'function')
    await waitFor(() => sourceTurnCompleted, 10000, 'the source turn completed before idle observation')
  }
  const taskId = new URL(page.url()).searchParams.get('taskId')
  assert.ok(taskId?.startsWith('kcoder:local:'), 'the source is an actual local Native task')
  const row = page.getByTestId(`runtime-local-task-row-${taskId}`)
  await row.click({ button: 'right' })
  try {
    await page.getByTestId(`runtime-local-task-menu-group-${taskId}`).click()
  } catch (failure) {
    await context.writeArtifactJson('source-menu-failure.json', {
      phase: 'start-group-menu', workspaceFailures,
      menus: await page.getByRole('menuitem').evaluateAll(items => items.map(item => ({
        text: item.textContent, disabled: item.disabled,
      }))),
      rowText: await row.innerText().catch(() => 'unavailable'),
    })
    await page.screenshot({ path: context.pathInArtifacts('source-menu-failure.png'), timeout: 5000 })
    throw failure
  }
  const wizard = page.getByTestId('group-chat-create')
  try {
    await expect(wizard).toBeVisible({ timeout: 30000 })
  } catch (failure) {
    await context.writeArtifactJson('source-wizard-failure.json', {
      phase: 'source-create-dialog', workspaceFailures,
      scopeChanges: await page.getByTestId('group-chat-workspace').getAttribute('data-scope-changes').catch(() => null),
      pageText: await page.locator('body').innerText({ timeout: 2000 }).catch(() => 'unavailable'),
    })
    await page.screenshot({ path: context.pathInArtifacts('source-wizard-failure.png'), timeout: 5000 })
    throw failure
  }
  const agentReadsBeforeGroup = agentListRequests
  await fillWizardMembers(wizard, ['Architect', 'Reviewer'], { limits: null })
  if (process.platform === 'win32') {
    // The completed task pane is now hidden and its auxiliary discovery stopped.
    // A visible conversation's periodic reads are work, not an idle sample.
    try {
      const sampling = await observeQuiescentIdle({ capture: observeNativeIdle,
        activity: () => ({ requests: requestActivity, pending: pending.size, lastRequestAt }) })
      const sample = sampling.samples[sampling.acceptedSample ?? sampling.samples.length - 1]
      if (!sampling.quiescent) quiescenceFailure = new Error('No quiescent probe acquired within the original 10000ms wait budget')
      idleObservation = { ...sample?.observation, uiState: 'ready_source_room_dialog',
        uiRequestsDuringSample: sample?.uiRequestsDuringSample ?? 0,
        quiescent: sampling.quiescent, sampling }
      await context.writeArtifactJsonInternal('source-native-idle.json', idleObservation)
    } catch (failure) {
      // Keep a failed idle measurement as a failed gate while collecting the user-visible outcome.
      quiescenceFailure = failure
      await context.writeArtifactJsonInternal('source-native-idle.json', { observed: false, reason: 'probe_failed' })
    }
  }
  await wizard.getByRole('button', { name: /^(Create group|创建群聊)$/ }).click()
  try {
    await expect(wizard).toBeHidden()
  } catch (failure) {
    creationDeadlineFailure = failure
    await context.writeArtifactJsonInternal('source-room-creation-deadline.json', { originalDeadlineMs: 5000 })
    // Observe the already-submitted request without clicking again; the original
    // deadline still fails this run after the downstream context diagnostics.
    await expect(wizard).toBeHidden({ timeout: 20000 })
  }
  const workbench = page.getByTestId('group-chat-workspace')
  await expect(workbench.getByTestId('group-chat-room')).toBeVisible()
  await workbench.getByTestId('group-chat-view-source').click()
  const sourceDialog = page.getByTestId('group-chat-source-dialog')
  await expect(sourceDialog).toContainText(PROMPT)
  await expect(sourceDialog).toContainText(REPLY)
  await page.screenshot({ path: context.pathInArtifacts('source-visible-in-room.png') })
  await page.keyboard.press('Escape')
  await expect(sourceDialog).toBeHidden()
  const rpc = await openPageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'source-room-observer')
  await initializeRpc(rpc, 'source-room-observer', { integrationScopeV1: true,
    groupChatSetupV1: true, groupChatRuntimeV1: true, groupChatListV1: true, groupChatSourceConversationV1: true })
  const list = await rpc.request('group/list', {})
  assert.equal(list.rooms.length, 1)
  const result = await rpc.request('group/read', { roomId: list.rooms[0].roomId, limit: 1 })
  const source = result.room.charter.source
  assert.ok(source && taskId.endsWith(':' + source.threadId))
  assert.equal(source.messages, 2)
  assert.equal(source.truncated, false)
  assert.ok(source.transcript.includes(PROMPT))
  assert.ok(source.transcript.includes(REPLY))
  await context.writeArtifactJsonInternal('source-context-observation.json', {
    messages: source.messages, truncated: source.truncated,
    includesPrompt: true, includesReply: true, taskMatched: true,
  })
  await page.screenshot({ path: context.pathInArtifacts('source-room.png') })
  await closeRpcAndWait(rpc)
  const hiddenOrdinaryPaneAgentRequests = agentListRequests - agentReadsBeforeGroup
  await page.getByTestId(`runtime-local-task-row-${taskId}`).click()
  await expect(page.getByTestId('message-user').filter({ hasText: PROMPT }).last()).toBeVisible()
  await expect(page.getByTestId('message-assistant').filter({ hasText: REPLY }).last()).toBeVisible()
  assert.equal(model.requests.length, 1, 'creating a source room does not run another inference')
  await context.writeArtifactJsonInternal('source-functional-observation.json', {
    binarySha256, durableSourceSnapshot: true, sourceConversationStillVisible: true,
    sourceMessages: source.messages, modelRequests: model.requests.length,
    initialSourceDeadlineMet: sourceDeadlineFailure === null,
    initialCreationDeadlineMet: creationDeadlineFailure === null,
    hiddenOrdinaryPaneAgentRequests,
  })
  let diagnosticsFailure = null
  {
    // A separate diagnostic distinguishes connected-UI polling from a Core with
    // no UI sockets. It never replaces the connected-idle assertions below.
    try {
      const connect = await capturePageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') })
      await page.goto('about:blank', { waitUntil: 'domcontentloaded' })
      await waitFor(() => pending.size === 0, 5000, 'source UI sockets closed')
      if (observeNativeIdle) {
        const samples = []
        for (let index = 0; index < 3; index++)
          samples.push({ ...await observeNativeIdle(), observedAtMs: Date.now() - observationStartedAtMs })
        await context.writeArtifactJsonInternal('source-native-idle-without-ui.json', { ...samples[0], samples })
      }
      // Two explicitly distinct diagnostic rooms compare warm source capture
      // with ordinary creation on this same Core, after the UI sockets close.
      // They never replay the original UI request or start another model turn.
      const comparison = []
      let modelRequestsAfterBlankRooms = null
      const probe = await connect('source-warm-create-diagnostic')
      try {
        await initializeRpc(probe, 'source-warm-create-diagnostic', {
          ...sourceObservationCapabilities, groupChatSetupV1: true, groupChatRuntimeV1: true,
          groupChatListV1: true, groupChatSourceConversationV1: true,
          groupChatArbitrationV1: true, groupChatDecisionPolicyV2: true,
          groupChatCharterUpdateV1: true,
        })
        for (const kind of ['plain', 'source']) {
          const params = { clientRequestId: `owned-warm-create-${kind}-${context.seed}`,
            decisionPolicyV2: true, draft: groupRoomFixtureDraft(),
            ...(kind === 'source' ? { sourceThreadId: source.threadId } : {}) }
          assert.equal(isContract('GroupChatCreateParams', params), true)
          const started = performance.now()
          const created = await probe.request('group/create', params, 20000)
          assert.equal(created.room.phase, 'configuring')
          if (kind === 'source') {
            assert.equal(created.room.charter.source.threadId, source.threadId)
            assert.equal(created.room.charter.source.messages, 2)
          }
          comparison.push({ kind, elapsedMs: performance.now() - started,
            sourceMessages: created.room.charter.source?.messages ?? 0 })
        }
        assert.equal(model.requests.length, 1, 'diagnostic blank rooms do not invoke a model')
        modelRequestsAfterBlankRooms = model.requests.length
        // Run after idle and creation probes so this cannot warm their original gates.
        await verifySourceContextConsumers(context, probe, result.room.roomId, source, sourceRequests)
      } finally {
        await context.writeArtifactJsonInternal('source-warm-create-comparison.json', {
          warmOnly: true, diagnosticRooms: comparison.length, comparison,
          originalUiCreationRpcMs: calls.find(call => call.method === 'group/create')?.elapsedMs,
          changesOriginalDeadlines: false, modelRequestsAfterBlankRooms,
          modelRequestsAfterMeeting: model.requests.length,
        })
        await closeRpcAndWait(probe)
      }
    } catch (error) {
      diagnosticsFailure = error
      await context.writeArtifactJson('source-postflow-diagnostics-failure.json', { unavailable: error.message })
    }
  }
  if (sourceDeadlineFailure) throw sourceDeadlineFailure
  if (creationDeadlineFailure) throw creationDeadlineFailure
  if (quiescenceFailure) throw quiescenceFailure
  // Retain the performance failure without preventing the source-context checks above.
  if (idleObservation) {
    assert.ok(idleObservation.quiescent, 'Connected idle sampling must contain no UI requests')
    const seconds = idleObservation.elapsedMs / 1000
    assert.ok(idleObservation.readOperations / seconds < 1000, 'An idle Core must not repeatedly reopen its complete scope chain')
    assert.ok(idleObservation.cpuSeconds / seconds < 0.35, 'An idle Core must not continuously occupy a CPU core')
  }
  if (diagnosticsFailure) throw diagnosticsFailure
  return { binarySha256, actualElectron: true, startedFromConversationList: true,
    durableSourceSnapshot: true, sourceConversationStillVisible: true,
    memberAndHostSourceRequests: true, modelReasoningNotUnderTest: true }
})
