import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { toNamespacedPath } from 'node:path'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { startChromium } from '../../harness/chromium.mjs'
import { startGateway } from '../../harness/gateway.mjs'
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs'
import { closeRpcAndWait, initializeRpc, openPageGatewayRpc, openRpc } from '../../harness/rpc.mjs'
import { requireExecutable, runE2E, waitFor } from '../../harness/run-context.mjs'
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs'
import { fillWizardMembers } from './group-chat-studio-fixture.mjs'

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-create-receipt-recovery',
  variantId: 'lost-create-receipt',
  tier: 'full-integration',
  modelPolicy: 'Actual Studio Web and Native room creation with one intentionally lost Gateway reply and no model work',
}, async context => {
  await assertRendererBuildFresh()
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN, 'explicit current Native CLI')
  const binarySha256 = createHash('sha256').update(await readFile(binary)).digest('hex')
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'group-create-receipt' })
  const model = await startApprovalModelFixture(context)
  const profile = context.pathInState('profile')
  await context.writeStateJson('profile/settings.json', {
    active_provider: 'fixture', model: 'group-fixture', max_retries: 0,
    group_chat: { enabled: true },
    providers: { fixture: { api_format: 'openai_chat_completions', authentication: { mode: 'none' },
      endpoint: model.baseUrl, default_model: 'group-fixture', context_window_tokens: 128000,
      max_output_tokens: 4096, output_headroom_tokens: 4096, discover_models: false, no_proxy: true,
      capabilities: { text: true, tools: true } } },
  })
  await context.writeStateJson('profile/trusted-folders.json', { trusted: [toNamespacedPath(workspace)], never: [] })
  const serversFile = await context.writeStateJson('servers.json', [{
    id: 'local', label: 'Owned group creation fixture', transport: 'local', runtime: 'kcoder', command: binary, workspace,
  }])
  const gateway = await startGateway(context, { workspace, serversFile, auth: true, env: { KCODER_CONFIG_DIR: profile } })
  const chromium = await startChromium(context)
  const page = await chromium.newPage({ viewport: { width: 1440, height: 900 } })
  const requestIds = []
  let routedSockets = 0
  let originalRoomId
  let freshRoomId
  let confirmedRoomId
  await page.routeWebSocket('**/rpc?**', socket => {
    routedSockets++
    const upstream = socket.connectToServer()
    const creates = new Map()
    socket.onMessage(raw => {
      const request = JSON.parse(String(raw))
      if (request.method === 'group/create') {
        requestIds.push(request.params.clientRequestId)
        creates.set(request.id, request.params.clientRequestId)
      }
      upstream.send(raw)
    })
    upstream.onMessage(raw => {
      const reply = JSON.parse(String(raw))
      const clientRequestId = creates.get(reply.id)
      creates.delete(reply.id)
      if (clientRequestId && reply.result?.room.roomId) {
        if (!originalRoomId) {
          originalRoomId = reply.result.room.roomId
          socket.close({ code: 1011, reason: 'Owned fixture lost the committed create reply' })
          upstream.close()
          return
        }
        if (clientRequestId === requestIds[0]) confirmedRoomId = reply.result.room.roomId
        else freshRoomId = reply.result.room.roomId
      }
      socket.send(raw)
    })
  })
  const create = /^(Create group|创建群聊)$/
  const close = /^(Close|关闭)$/
  const check = /^(Check creation|核对创建结果)$/
  await page.goto(gateway.baseUrl)
  await page.locator('input[name="token"]').fill(gateway.authToken)
  await Promise.all([page.waitForURL(url => !url.pathname.startsWith('/login')), page.locator('button[type="submit"]').click()])
  await page.getByTestId('group-chat-button').click({ timeout: 90000 })
  const workbench = page.getByTestId('group-chat-workspace')
  const newGroup = workbench.getByTestId('group-chat-new')
  const pending = workbench.getByTestId('group-chat-pending-creation')
  const wizard = page.getByTestId('group-chat-create')
  const room = workbench.getByTestId('group-chat-room')
  try {
    await newGroup.click({ timeout: 30000 })
    await fillWizardMembers(wizard, ['Architect', 'Reviewer'], { limits: null })
    await wizard.getByRole('button', { name: create }).click()
    await waitFor(() => Boolean(originalRoomId), 30000, 'Native confirms the first creation before the test drops its reply')
    if (await wizard.isVisible()) await wizard.getByRole('button', { name: close, exact: true }).click({ timeout: 30000 })
    await expect(pending).toBeVisible({ timeout: 30000 })
    await expect(newGroup).toHaveAccessibleName(/^(New group|新建群聊)$/)
    assert.equal(requestIds.length, 1, 'A dropped receipt does not silently replay the create')

    await newGroup.click()
    await expect(wizard.getByRole('button', { name: create })).toBeVisible()
    await expect(wizard.getByRole('button', { name: check })).toHaveCount(0)
    await wizard.getByRole('button', { name: close, exact: true }).click()
    await expect(pending).toBeVisible()
    assert.equal(requestIds.length, 1, 'Opening and closing a fresh unsent draft does not replay the previous create')

    await newGroup.click()
    await fillWizardMembers(wizard, ['Planner', 'Verifier'], { limits: null })
    await wizard.getByRole('button', { name: create }).click()
    await expect(wizard).toBeHidden({ timeout: 30000 })
    assert.ok(freshRoomId && freshRoomId !== originalRoomId, 'A fresh submission creates a separate room')
    await expect(room).toHaveAttribute('data-room-id', freshRoomId)
    assert.equal(requestIds.length, 2)
    assert.notEqual(requestIds[0], requestIds[1], 'A new draft must receive its own stable ID')
    await expect(pending).toBeVisible()

    await pending.getByTestId('group-chat-check-creation').click()
    await expect(wizard.getByRole('button', { name: check })).toBeVisible()
    assert.equal(requestIds.length, 2, 'Opening the recovery dialog is read-only')
    await wizard.getByRole('button', { name: check }).click()
    await expect(wizard).toBeHidden({ timeout: 30000 })
    await expect(pending).toHaveCount(0)
    assert.equal(confirmedRoomId, originalRoomId)
    await expect(room).toHaveAttribute('data-room-id', originalRoomId)
    assert.deepEqual(requestIds, [requestIds[0], requestIds[1], requestIds[0]], 'Only explicit recovery retries the original stable ID')

    const observer = await openPageGatewayRpc(context, page, gateway, 'create-receipt-observer', {
      open(url, options) {
        const endpoint = new URL(url)
        endpoint.searchParams.set('purpose', 'group')
        endpoint.searchParams.set('workspace', workspace)
        return openRpc(endpoint.href, options)
      },
    })
    try {
      await initializeRpc(observer, 'create-receipt-proof', {
        integrationScopeV1: true, groupChatSetupV1: true, groupChatListV1: true, groupChatRuntimeV1: true,
      })
      const { rooms } = await observer.request('group/list', {})
      assert.deepEqual(rooms.map(room => room.roomId).sort(), [originalRoomId, freshRoomId].sort(),
        'A lost receipt and its recovery cannot create a duplicate room')
    } finally {
      await closeRpcAndWait(observer)
    }
    assert.equal(model.requests.length, 0)
    return { actualChromium: true, binarySha256, recoveredOriginalRoom: true,
      newDraftSeparate: true, createRequests: requestIds.length, modelRequests: 0 }
  } catch (failure) {
    await context.writeArtifactJson('group-create-receipt-page.json', {
      pageText: await workbench.innerText({ timeout: 1000 }).catch(() => 'unavailable'),
      wizardVisible: await wizard.isVisible(),
    })
    throw failure
  } finally {
    await context.writeArtifactJson('group-create-receipt-observation.json', {
      routedSockets, firstCreateConfirmedByNative: !!originalRoomId, requests: requestIds.length,
      secondRoomDistinct: !!freshRoomId && freshRoomId !== originalRoomId,
      recoveryMatchedOriginalRoom: !!confirmedRoomId && confirmedRoomId === originalRoomId,
      distinctRequestIds: new Set(requestIds).size,
    })
    await page.close()
  }
})
