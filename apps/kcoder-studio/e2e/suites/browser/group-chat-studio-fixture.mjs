import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs'
import { createNativeHostPreparationObserver, observeGroupRpc } from '../../harness/group-rpc-observation.mjs'
import { closeRpcAndWait, initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { requireExecutable } from '../../harness/run-context.mjs'
import { startSourceDesktop } from '../../harness/source-desktop.mjs'
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs'
import { writeNativeFixtureSettings } from '../../harness/native-fixture-settings.mjs'
import { groupRoomFixtureDraft } from '../../harness/group-room-draft.mjs'

/** First Native accept (60 s) + initialize (20 s) + 10 s for the renderer to show the entry. */
export const STUDIO_GROUP_ENTRY_TIMEOUT_MS = 90_000

/** Prepare the owned host without requiring navigation unrelated to its scenario. */
export async function startStudioGroupHost(context, model, groupSettings = {}, { officeEnabled = false, desktopEnv } = {}) {
  const supportedWindows = process.platform === 'win32' && process.arch === 'x64'
  const supportedLinux = process.platform === 'linux' && Boolean(process.getuid?.())
  if (!supportedWindows && !supportedLinux) {
    throw new Error('UNMET_PREREQUISITE: Windows x64 private desktop or owned ordinary Linux account and actual Electron required')
  }
  const installedRoot = process.env.KCODER_E2E_PACKAGED_DIR
  if (installedRoot) assert.ok(supportedWindows && isAbsolute(installedRoot), 'Installed group acceptance requires an absolute actual Windows installation')
  const installedIdentity = installedRoot ? {
    manifestSha256: process.env.KCODER_E2E_PACKAGED_MANIFEST_SHA256,
    hostSha256: process.env.KCODER_E2E_PACKAGED_HOST_SHA256,
  } : undefined
  const binary = await requireExecutable(installedRoot ? join(installedRoot, 'resources/bin/kcoder.exe') : process.env.KCODER_E2E_KCODER_BIN, 'explicit current Native CLI')
  await requireExecutable(installedRoot ? join(installedRoot, 'kcoder-studio.exe') : process.env.KCODER_E2E_ELECTRON_BIN, 'explicit Electron binary')
  if (!installedRoot) await assertRendererBuildFresh()
  const binarySha256 = createHash('sha256').update(await readFile(binary)).digest('hex')
  if (installedRoot) {
    assert.match(process.env.KCODER_E2E_PACKAGED_NATIVE_SHA256 ?? '', /^[a-f0-9]{64}$/)
    assert.equal(binarySha256, process.env.KCODER_E2E_PACKAGED_NATIVE_SHA256, 'Fixture preparation must use the externally pinned installed Native')
  }
  const { path: workspace } = await materializeWorkspace(context, 'git-history', { instanceId: 'studio-groups' })
  const profile = context.pathInState('profile')
  const settings = {
    active_provider: 'fixture', model: 'group-fixture', max_retries: 0,
    // These suites drive the manual decision gates, so they opt out of the default hands-off room.
    group_chat: { enabled: true, auto_adopt_decisions: false, ...groupSettings },
    ...(officeEnabled ? { integrations: { office: { enabled: true } } } : {}),
    providers: { fixture: { api_format: 'openai_chat_completions', authentication: { mode: 'none' },
      endpoint: model.baseUrl, default_model: 'group-fixture', context_window_tokens: 128000,
      max_output_tokens: 4096, output_headroom_tokens: 4096, discover_models: false, no_proxy: true } },
  }
  if (supportedWindows) {
    await writeNativeFixtureSettings(context, 'profile/settings.json', settings, { binary, workspace })
    const trust = context.spawnOwned('trust-group-workspace', binary, ['--cwd', workspace, 'trust', 'add', '--path', workspace], {
      cwd: workspace, env: context.isolatedEnvironment({ KCODER_CONFIG_DIR: profile }),
    })
    const code = await new Promise((resolve, reject) => { trust.once('error', reject); trust.once('close', resolve) })
    assert.equal(code, 0, 'Native must persist its canonical Windows trust decision')
  } else {
    await context.writeStateJson('profile/settings.json', settings)
    await context.writeStateJson('profile/trusted-folders.json', { trusted: [workspace], never: [] })
  }
  const servers = await context.writeStateJson('servers.json', [
    { id: 'local', label: 'Owned Studio group fixture', transport: 'local', runtime: 'kcoder', command: binary, workspace },
  ])
  // Session-read timings (no identifiers) let a slow first workbench connection be placed.
  const preparation = createNativeHostPreparationObserver()
  context.addCleanup('retain bounded Native host preparation timings', () =>
    context.writeArtifactJsonInternal('native-host-preparation-observations.json', preparation.snapshot()))
  const desktop = await startSourceDesktop(context, { label: 'group-studio-electron', profile, workspace,
    ...(installedRoot ? { installedDirectory: installedRoot, installedIdentity } : { servers, kcoderBin: binary }), retireNativeScope: true,
    observeOutput: preparation.push, env: { KCODER_E2E_AUTH_OBSERVE: '1', ...desktopEnv } })
  const { page } = desktop
  // Observe the first navigation and list request too, including failed startup.
  // Registering after the empty list lost the timings of the cold path itself.
  await observeGroupRpc(context, page)
  return { ...desktop, binarySha256, workspace }
}

export async function openStudioGroup(context, model, groupSettings = {}, options = {}) {
  const desktop = await startStudioGroupHost(context, model, groupSettings, options)
  const { page, binarySha256, workspace } = desktop
  const navigation = page.getByTestId('group-chat-button')
  // Measure the entry against the suite deadline once Native and the renderer begin negotiation.
  const navigationStarted = Date.now()
  try {
    await expect(navigation).toBeVisible({ timeout: STUDIO_GROUP_ENTRY_TIMEOUT_MS })
    await context.writeArtifactJsonInternal('group-startup-entry.json', {
      visibleAfterMs: Date.now() - navigationStarted,
      limitMs: STUDIO_GROUP_ENTRY_TIMEOUT_MS,
    })
  } catch (failure) {
    // Separate a Native negotiation failure from a renderer presentation failure.
    const startup = await page.evaluate(() => ({
      pathname: location.pathname,
      hasRpcToken: Boolean(document.querySelector('meta[name="kcoder-rpc-token"]')?.content),
      hasRenderer: Boolean(document.getElementById('root')?.childElementCount),
    })).catch(() => null)
    let negotiated = null
    if (startup?.hasRpcToken) {
      const baseUrl = new URL(page.url()).origin
      const keys = ['integrationScopeV1', 'groupChatSetupV1', 'groupChatListV1', 'groupChatRuntimeV1']
      try {
        const rpc = await openPageGatewayRpc(context, page, { baseUrl, wsUrl: baseUrl.replace(/^http/, 'ws') }, 'group-startup-diagnostics')
        const result = await initializeRpc(rpc, 'group-startup-diagnostics', Object.fromEntries(keys.map(key => [key, true])))
        negotiated = Object.fromEntries(keys.map(key => [key, result.capabilities.experimental[key] === true]))
      } catch {
        negotiated = 'unavailable'
      }
    }
    await context.writeArtifactJsonInternal('group-startup-observation.json', {
      startup, negotiated,
      pageText: await page.locator('body').innerText({ timeout: 1000 }).catch(() => 'unavailable'),
    })
    throw failure
  }
  await navigation.click()
  const workbench = page.getByTestId('group-chat-workspace')
  await expect(workbench).toBeVisible()
  try {
    await expect(workbench.getByText(/No group chats yet|还没有群聊。/)).toBeVisible({ timeout: 15000 })
  } catch (failure) {
    // Preserve the owned fixture's public failure state before its desktop is released.
    let listObservation = null
    try {
      const baseUrl = new URL(page.url()).origin
      const rpc = await openPageGatewayRpc(context, page, { baseUrl, wsUrl: baseUrl.replace(/^http/, 'ws') }, 'group-list-diagnostics')
      await initializeRpc(rpc, 'group-list-diagnostics', {
        integrationScopeV1: true, groupChatSetupV1: true, groupChatListV1: true, groupChatRuntimeV1: true,
      })
      try {
        const result = await rpc.request('group/list', {})
        listObservation = { roomCount: result.rooms?.length, unavailable: result.unavailable }
      } catch (error) {
        const nativeReason = rpc.messages().findLast(frame => frame.error)?.error?.data?.reason
        listObservation = { error: String(error), nativeReason }
      }
    } catch (error) {
      listObservation = { connectionError: String(error) }
    }
    await context.writeArtifactJsonInternal('group-workspace-observation.json', {
      pageText: await page.locator('body').innerText({ timeout: 1000 }).catch(() => 'unavailable'),
      listObservation,
    })
    throw failure
  }
  return { binarySha256, page, workbench, navigation, workspace, observeNativeIdle: desktop.observeNativeIdle }
}

const FIXTURE_MODEL = JSON.stringify(['fixture', 'group-fixture'])

function requestData(body) {
  return (body.messages ?? []).flatMap(message => {
    const blocks = Array.isArray(message.content) ? message.content.map(block => block.text) : [message.content]
    return blocks.flatMap(text => {
      if (typeof text !== 'string') return []
      try { return [JSON.parse(text)] } catch { return [] }
    })
  })
}

/**
 * Classifies the tool-less work beside the meeting: the recorder's item summaries and
 * minutes, and consultation answers. The shared discussion summary is also tool-less but
 * is none of these, so it stays with the suite's own script.
 */
export function groupTextWork(body) {
  if (body.tools?.length) return undefined
  const data = requestData(body)
  if (data.some(item => item?.kind === 'minutes_request')) return { kind: 'minutes' }
  const question = data.find(item => item?.kind === 'user_question')
  if (question) {
    const system = JSON.stringify(body.messages.find(message => message.role === 'system')?.content ?? '')
    const alias = system.match(/You are (Member \d+),/)?.[1]
    // Only the recorder's record lists the members by name.
    const answerer = data.some(item => item?.kind === 'members') ? 'recorder' : alias ?? 'member'
    return { kind: 'consult', question: question.question, answerer }
  }
  const item = data.find(entry => typeof entry?.instruction === 'string' && 'speaker' in entry && 'content' in entry)
  if (item) return { kind: 'item_summary', item: item.kind, speaker: item.speaker }
  return undefined
}

/** Deterministic text for each kind of work beside the meeting. */
export const recorderText = {
  summary: work => `Owned summary of the ${work.item} by ${work.speaker}.`,
  minutes: {
    direction: 'Owned minutes direction',
    consensus: ['Owned consensus point'],
    openQuestions: ['Owned open question'],
    markdown: '# Owned minutes\n\nOwned full minutes body.',
  },
  answer: work => `Owned consult answer from ${work.answerer}.`,
}

function textSteps(text) {
  return [{ delta: { role: 'assistant', content: text } }, { finishReason: 'stop' }]
}

/**
 * Wraps a suite's member script so the recorder's summaries and minutes and consultation
 * answers get scripted replies. The suite sees only member requests; `memberRequestNumber`
 * counts those, while `requestNumber` stays the Provider's own for outcome lookups.
 */
export function groupProviderScript(memberSteps, { maxTextWork = 64 } = {}) {
  const record = { member: 0, text: [] }
  const steps = ({ body, requestNumber }) => {
    const work = groupTextWork(body)
    if (!work) {
      record.member++
      return memberSteps({ body, requestNumber, memberRequestNumber: record.member })
    }
    record.text.push({ requestNumber, ...work })
    if (record.text.length > maxTextWork) return [{ finishReason: 'stop' }]
    if (work.kind === 'minutes') return textSteps(JSON.stringify(recorderText.minutes))
    if (work.kind === 'consult') return textSteps(recorderText.answer(work))
    return textSteps(recorderText.summary(work))
  }
  return { steps, record }
}

/** Opens the wizard's advanced settings, where names, limits and the recorder model live. */
export async function openAdvancedSettings(wizard) {
  const summary = wizard.getByText(/^(Advanced settings|高级设置)$/)
  const details = wizard.locator('details').filter({ hasText: /Advanced settings|高级设置/ })
  if (await details.getAttribute('open') === null) await summary.click()
  await expect(details).toHaveAttribute('open', '')
}

/** Picks the recorder model; by default the recorder uses the host's model. */
export async function chooseRecorder(wizard, value = FIXTURE_MODEL) {
  await openAdvancedSettings(wizard)
  const select = wizard.getByRole('combobox', { name: /^(Recorder model|记录员模型)$/ })
  assert.deepEqual(await select.selectOption({ value }, { timeout: 15000 }), [value])
}

/**
 * Names the members of a new room in the wizard: the default template has three, and the
 * suites keep the former explicit display names, models and limits.
 */
export async function fillWizardMembers(wizard, members, { limits = { tokens: '200000', discussion: '15' } } = {}) {
  let count = await wizard.getByRole('group', { name: /^(?:Member |群员)\d+$/ }).count()
  for (; count > members.length; count--) {
    await wizard.getByRole('button', { name: new RegExp(`^(Remove member|移除成员) ${count}$`) }).click()
  }
  for (; count < members.length; count++) await wizard.getByRole('button', { name: /^(Add member|添加成员)$/ }).click()
  for (let index = 0; index < members.length; index++) {
    const member = wizard.getByRole('group', { name: new RegExp(`^(?:Member |群员)${index + 1}$`) })
    const select = member.getByRole('combobox', { name: /^(Model|模型)$/ })
    assert.deepEqual(await select.selectOption({ value: FIXTURE_MODEL }, { timeout: 15000 }), [FIXTURE_MODEL])
    await member.getByRole('button', { name: /^(Advanced options|高级选项)$/ }).click()
    await member.getByLabel(/^(Display name|显示名称)$/).fill(members[index])
  }
  if (limits) {
    await openAdvancedSettings(wizard)
    // Limits are optional now; these suites keep the former token and discussion limits.
    await wizard.getByLabel(/^(Total tokens \(optional\)|Token 总量（选填）)$/).fill(limits.tokens)
    await wizard.getByLabel(/^(Discussion messages \(optional\)|讨论消息数（选填）)$/).fill(limits.discussion)
  }
}

/** Opens the room's "More controls" disclosure, which starts closed whenever a room view mounts. */
export async function openMoreControls(room) {
  const more = room.getByTestId('group-chat-more')
  if (await more.getAttribute('open') === null) await more.getByTestId('group-chat-more-toggle').click()
  await expect(more).toHaveAttribute('open', '')
}

/** Open the same turn and activity disclosures used in an ordinary conversation. */
export async function expandConversationActivity(message) {
  const turn = message.getByTestId('final-processing-toggle')
  await expect(turn).toBeVisible({ timeout: 10000 })
  if (await turn.getAttribute('aria-expanded') === 'false') await turn.click()
  const activities = message.getByTestId('process-activity-toggle')
  for (const activity of await activities.all()) {
    if (await activity.getAttribute('aria-expanded') === 'false') await activity.click()
  }
}

/** Confirm the existing room topic through the same explicit meeting action as a user. */
export async function startConfiguredMeeting(room, { manual = false } = {}) {
  const topic = await room.locator('h2[title]').innerText()
  assert.ok(topic.trim())
  if (manual) {
    const policy = room.getByTestId('group-chat-arbitration-menu')
    await policy.click()
    await room.page().getByTestId('group-arbitration-manual').click()
    await expect(policy).toHaveAccessibleName(/Manual|Human|人工/i)
  }
  const add = room.getByTestId('group-composer-add')
  await add.click()
  await room.page().getByTestId('group-composer-start-meeting').click()
  const dialog = room.page().getByTestId('group-meeting-agenda')
  await expect(dialog.getByRole('textbox')).toHaveValue('')
  await dialog.getByRole('textbox').fill(topic)
  await dialog.getByRole('button', { name: /^(Start meeting|发起会议)$/ }).click()
  await expect(dialog).toBeHidden()
}

/** Return from either full-screen details view to the room's conversation. */
export async function showRoomTab(room) {
  const back = room.getByTestId('group-chat-record-back')
  if (await back.isVisible()) await back.click()
  const close = room.page().getByTestId('group-chat-detail-close')
  if (await close.isVisible()) await close.click()
  await expect(room.getByTestId('group-chat-messages')).toBeVisible()
}

/** The ZIP baseline keeps the record in a full workspace view, opened explicitly. */
export async function showRoomRecord(room) {
  const record = room.getByTestId('group-chat-minutes-dialog')
  if (!await record.isVisible()) {
    const more = room.getByTestId('group-chat-more')
    if (await more.getAttribute('open') !== null) await more.getByTestId('group-chat-more-toggle').click()
    await room.getByTestId('group-chat-minutes-open').click()
  }
  await expect(record).toBeVisible()
}

/** Return from the retained full record before using the room list beneath it. */
export async function selectStudioGroupRoom(workbench, name) {
  await expect(workbench).toBeVisible()
  const back = workbench.getByTestId('group-chat-record-back')
  if (await back.isVisible()) await back.click()
  await workbench.getByRole('button', { name, exact: true }).click()
}

export async function createStudioGroup(context, model, { topic = 'Studio verified group room', groupSettings = {}, members = ['Architect', 'Reviewer'], desktopEnv, webSources, webEnabled } = {}) {
  const { binarySha256, page, workbench, workspace } = await openStudioGroup(context, model, groupSettings, { desktopEnv })
  await createRoomFromWizard({ page, workbench }, { topic, members, webSources, webEnabled })
  return { binarySha256, page, workbench, topic, workspace }
}

/** Seed through the public Native RPC for meeting-only scenarios. Wizard performance has its own suite. */
export async function createStudioGroupViaRpc(context, model, { topic, groupSettings = {}, members, budget = {} }) {
  const opened = await openStudioGroup(context, model, groupSettings)
  const { page, workbench } = opened
  const origin = new URL(page.url()).origin
  const setup = await openPageGatewayRpc(context, page,
    { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'group-rpc-setup')
  const capabilities = await initializeRpc(setup, 'group-rpc-setup', {
    integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true,
    groupChatArbitrationV1: true, groupChatDecisionPolicyV2: true,
  })
  assert.equal(capabilities.capabilities.experimental.groupChatDecisionPolicyV2, true)
  const { room } = await setup.request('group/create', {
    clientRequestId: 'owned-meeting-only-setup',
    decisionPolicyV2: true,
    draft: groupRoomFixtureDraft({ members, budget, charter: { topic, goal: 'Verify the automatic meeting and its UI' } }),
  })
  assert.equal(room.budget.totalTokens ?? null, budget.totalTokens ?? null)
  assert.equal(room.budget.discussionMessages ?? null, budget.discussionMessages ?? null)
  await closeRpcAndWait(setup)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByTestId('group-chat-button').click({ timeout: STUDIO_GROUP_ENTRY_TIMEOUT_MS })
  await workbench.getByRole('button', { name: topic, exact: true }).click({ timeout: 15000 })
  await expect(workbench.getByTestId('group-chat-room')).toHaveAttribute('data-room-id', room.roomId)
  return { ...opened, topic }
}

/**
 * Creates a room with only its members and host, then gives it a charter through the
 * room's charter editor so the room still waits in Configuring: suites set up the room
 * and then press "Start discussion" themselves. The topic composer that starts at once is
 * covered by the create suite.
 */
export async function createRoomFromWizard({ page, workbench }, { topic, members = ['Architect', 'Reviewer'], webSources, webEnabled, arbiter } = {}) {
  await expect(workbench.getByTestId('group-chat-new')).toBeEnabled({ timeout: 30000 })
  await workbench.getByTestId('group-chat-new').click()
  const wizard = page.getByTestId('group-chat-create')
  await expect(wizard).toBeVisible()
  await expect(wizard.getByLabel(/^(Topic|主题)$/)).toHaveCount(0)
  await fillWizardMembers(wizard, members)
  const web = wizard.getByRole('checkbox', { name: /^(Allow public web access for this group|允许此群聊访问公开网络)$/ })
  if (webEnabled === false && await web.count()) await web.uncheck()
  else if (webSources?.length) await expect(web).toBeChecked()
  if (arbiter) {
    // The host defaults to the first member; the recorder is never offered.
    const choice = wizard.getByTestId('group-chat-create-arbiter')
      .getByRole('radio', { name: new RegExp(`^(Make ${arbiter} the host|设 ${arbiter} 为房主)$`) })
    await choice.check()
    await expect(choice).toBeChecked()
  }
  await wizard.getByRole('button', { name: /^(Create group|创建群聊)$/ }).click()
  await expect(wizard).toBeHidden()
  const room = workbench.getByTestId('group-chat-room')
  await expect(room.getByRole('heading', { name: /^(Untitled group chat|未设主题)$/ })).toBeVisible()
  await expect(room.getByTestId('group-chat-topic-composer')).toBeVisible()
  await setRoomCharter(page, room, {
    topic,
    goal: 'Verify the ordinary-account room setup',
    background: webSources?.length ? webSources.map(source => `Owned reference <${source}>`).join('\n') : '',
  })
  await expect(workbench.getByRole('heading', { name: topic })).toBeVisible()
  await expect(workbench.getByRole('button', { name: topic, exact: true })).toBeVisible()
}

/** Writes the charter of a waiting room through its editor in "More controls". */
export async function setRoomCharter(page, room, { topic, goal, background, attachments }) {
  await openMoreControls(room)
  await room.getByRole('button', { name: /^(Edit charter|编辑章程)$/ }).click()
  const editor = page.getByTestId('group-chat-charter-editor')
  await expect(editor).toBeVisible()
  await editor.getByLabel(/^(Topic|主题)$/).fill(topic)
  await editor.getByLabel(/^(Goal|目标)$/).fill(goal)
  if (background) await editor.getByLabel(/^(Background \(optional\)|背景（选填）)$/).fill(background)
  if (attachments?.length) {
    await editor.getByRole('textbox', { name: /^(Workspace file paths|工作区文件路径)/ }).fill(attachments.join('\n'))
  }
  await editor.getByRole('button', { name: /^(Save charter|保存章程)$/ }).click()
  await expect(editor).toBeHidden()
}

/** Read a bounded, confirmed room history through the caller's owned RPC peer. */
export async function readStudioGroupEvents(rpc, roomId) {
  const rows = []
  let cursor = 0
  for (let index = 0; index < 32; index++) {
    const page = await rpc.request('group/read', { roomId, afterSequence: cursor, limit: 16 })
    rows.push(...page.events)
    if (page.nextAfterSequence >= page.observedThrough) return rows
    cursor = page.nextAfterSequence
  }
  throw new Error('Owned room evidence exceeded the page budget')
}
