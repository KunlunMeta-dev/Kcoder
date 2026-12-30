import { StringDecoder } from 'node:string_decoder'
import startupRecords from './windows-gateway-startup-records.cjs'

/** Keep only fixed load/preparation fields from the owned host's bounded output tail. */
export function nativeHostPreparationObservations(output) {
  const captures = []
  const preparation = []
  const startup = []
  const providerClients = []
  const catalog = []
  const setup = []
  const selectedLaunch = []
  const desktopStartup = []
  const desktopWindows = []
  const gatewayRpc = []
  const readerAttachments = []
  const actorWork = []
  const driverWork = []
  const admissionFailures = []
  const capabilityFailures = []
  const admissionStages = new Set(['call_revoked', 'lifecycle_changed', 'prefix_busy', 'prefix_unconfirmed',
    'prefix_unavailable', 'projection_denied', 'authority_denied', 'reserve_denied', 'stream_current_denied',
    'usage_failed', 'finish_failed', 'usage_settlement_failed', 'admission_settlement_changed'])
  const workStages = {
    actor: new Set(['owner', 'commands', 'baseline', 'driver', 'publish']),
    driver: new Set(['lease', 'refresh', 'control', 'settle', 'record', 'answer', 'progress']),
  }
  const gatewayMethods = new Set(['initialize', 'thread/start', 'integrations/scope/read',
    'group/create', 'group/validate', 'group/read', 'group/list'])
  const desktopStages = new Set(['status_created', 'status_ready', 'main_start', 'gateway_config_ready',
    'port_ready', 'gateway_starting', 'gateway_ready', 'session_ready', 'renderer_loading', 'renderer_document_loaded',
    'renderer_frame_ready', 'renderer_readiness_timeout', 'renderer_ready', 'main_ready'])
  const catalogStages = new Set(['started', 'document_loaded', 'sources_loaded', 'models_resolved', 'revision_loaded'])
  const setupStages = new Set(['started', 'authority_verified', 'settings_loaded', 'catalog_loaded',
    'list_loaded', 'draft_checked', 'baseline_captured', 'authority_rechecked', 'room_created', 'history_verified'])
  const setupOperations = new Set(['read', 'list', 'validate', 'create'])
  const stages = new Set(['started', 'host_ready', 'producer_ready', 'peer_ready', 'existing_peer_ready'])
  const startupStages = new Set(['entry', 'settings_loaded', 'workspace_admitted',
    'provider_ready', 'extensions_ready', 'skills_ready', 'engine_ready'])
  for (const line of output.split(/\r?\n/)) {
    let value
    // Each forwarding layer prefixes chunks, including chunks inside a JSON line.
    const cleaned = line.replace(/\[(?:gateway|app-server)\]\s*/g, '')
    try {
      value = JSON.parse(cleaned.startsWith('KCODER_STARTUP_OBSERVE ')
        ? cleaned.slice('KCODER_STARTUP_OBSERVE '.length) : cleaned)
    } catch { continue }
    const unavailable = startupRecords.capabilityUnavailableRecord(value)
    if (unavailable) {
      capabilityFailures.push(unavailable)
      continue
    }
    if (value?.event === 'gateway_rpc_observed' && gatewayMethods.has(value.method) &&
      ['admitted', 'forwarded', 'responded'].includes(value.stage) &&
      ['broker', 'request', 'atMs'].every(field => Number.isSafeInteger(value[field]) && value[field] > 0) &&
      Number.isSafeInteger(value.elapsedMs) && value.elapsedMs >= 0) {
      gatewayRpc.push({ broker: value.broker, request: value.request, method: value.method,
        stage: value.stage, atMs: value.atMs, elapsedMs: value.elapsedMs })
      continue
    }
    if (cleaned.startsWith('KCODER_STARTUP_OBSERVE ') && desktopStages.has(value?.stage) &&
      Number.isSafeInteger(value.at) && value.at > 0) {
      desktopStartup.push({ stage: value.stage, at: value.at })
      continue
    }
    if (value?.event === 'native_desktop_window_observed' &&
      ['ready_to_show', 'load_complete'].includes(value.stage) &&
      ['current', 'quitting', 'destroyed'].every(field => typeof value[field] === 'boolean')) {
      const state = { stage: value.stage, current: value.current, quitting: value.quitting, destroyed: value.destroyed }
      if (value.destroyed) desktopWindows.push(state)
      else if (typeof value.visible === 'boolean' && typeof value.minimized === 'boolean' &&
        /^0x[0-9a-f]{1,16}$/.test(value.hwnd ?? ''))
        desktopWindows.push({ ...state, visible: value.visible, minimized: value.minimized, hwnd: value.hwnd })
      continue
    }
    if (value?.event === 'native_rpc_selected_launch_observed') {
      const fields = ['identityMatched', 'profileMatched', 'workspaceMatched', 'settingsMatched', 'imageMatched']
      if (fields.every(field => typeof value[field] === 'boolean'))
        selectedLaunch.push(Object.fromEntries(fields.map(field => [field, value[field]])))
      continue
    }
    if (value?.event === 'native_group_admission_failed' && admissionStages.has(value.stage)) {
      admissionFailures.push({ stage: value.stage })
      continue
    }
    const duration = Number.isSafeInteger(value?.elapsedMs) && value.elapsedMs >= 0
    if (value?.event === 'native_group_work_observed' && duration) {
      const allowed = typeof value.kind === 'string' && Object.hasOwn(workStages, value.kind)
        ? workStages[value.kind] : null
      const sections = value.sections && typeof value.sections === 'object' && !Array.isArray(value.sections)
        ? Object.entries(value.sections) : []
      if (allowed && sections.length > 0 && sections.length <= allowed.size &&
        sections.every(([stage, elapsed]) => allowed.has(stage) && Number.isSafeInteger(elapsed) && elapsed >= 0) &&
        sections.reduce((sum, [, elapsed]) => sum + elapsed, 0) <= value.elapsedMs)
        (value.kind === 'actor' ? actorWork : driverWork).push({ elapsedMs: value.elapsedMs,
          sections: Object.fromEntries(sections) })
      continue
    }
    if (value?.event === 'native_group_reader_attachment_observed' &&
      typeof value.retained === 'boolean' && duration) {
      readerAttachments.push({ retained: value.retained, elapsedMs: value.elapsedMs })
      continue
    }
    if (value?.event === 'native_provider_client_built' && value.family === 'openai' && duration) {
      providerClients.push({ family: 'openai', elapsedMs: value.elapsedMs })
      continue
    }
    if (value?.event === 'native_provider_catalog_observed' && catalogStages.has(value.stage) && duration) {
      catalog.push({ stage: value.stage, elapsedMs: value.elapsedMs })
      continue
    }
    if (value?.event === 'native_group_setup_observed' && setupOperations.has(value.operation) &&
      setupStages.has(value.stage) && duration) {
      setup.push({ operation: value.operation, stage: value.stage, elapsedMs: value.elapsedMs })
      continue
    }
    if (value?.event === 'native_app_server_startup_observed' &&
      ['core', 'frontend'].includes(value.role) && startupStages.has(value.stage) &&
      Number.isSafeInteger(value.elapsedMs) && value.elapsedMs >= 0) {
      startup.push({ role: value.role, stage: value.stage, elapsedMs: value.elapsedMs })
      continue
    }
    if (value?.event === 'native_rpc_prepare_observed' && stages.has(value.stage) &&
      Number.isSafeInteger(value.elapsedMs) && value.elapsedMs >= 0) {
      preparation.push({ stage: value.stage, elapsedMs: value.elapsedMs })
      continue
    }
    if (!['native_channel_original_image_capture_observed', 'native_scope_original_image_capture_observed'].includes(value?.event) ||
      typeof value.currentProcess !== 'boolean' ||
      !Number.isSafeInteger(value.bytes) || value.bytes < 4096 || value.bytes > 1024 ** 3 ||
      !Number.isSafeInteger(value.elapsedMs) || value.elapsedMs < 0) continue
    captures.push({ currentProcess: value.currentProcess, bytes: value.bytes, elapsedMs: value.elapsedMs })
  }
  return { tailOnly: true, captures: captures.slice(-64), preparation: preparation.slice(-64),
    ...(startup.length ? { startup: startup.slice(-64) } : {}),
    ...(providerClients.length ? { providerClients: providerClients.slice(-64) } : {}),
    ...(catalog.length ? { catalog: catalog.slice(-64) } : {}),
    ...(setup.length ? { setup: setup.slice(-64) } : {}),
    ...(selectedLaunch.length ? { selectedLaunch: selectedLaunch.slice(-64) } : {}),
    ...(desktopStartup.length ? { desktopStartup: desktopStartup.slice(-64) } : {}),
    ...(desktopWindows.length ? { desktopWindows: desktopWindows.slice(-64) } : {}),
    ...(readerAttachments.length ? { readerAttachments: readerAttachments.slice(-64) } : {}),
    ...(actorWork.length ? { actorWork: actorWork.slice(-64) } : {}),
    ...(driverWork.length ? { driverWork: driverWork.slice(-64) } : {}),
    ...(admissionFailures.length ? { admissionFailures: admissionFailures.slice(-64) } : {}),
    ...(capabilityFailures.length ? { capabilityFailures: capabilityFailures.slice(-64) } : {}),
    ...(gatewayRpc.length ? { gatewayRpc: gatewayRpc.slice(-64) } : {}) }
}

/** Retain cold and recent fixed timings while raw owned output continues to stream. */
export function createNativeHostPreparationObserver() {
  const keys = ['captures', 'preparation', 'startup', 'providerClients', 'catalog', 'setup', 'selectedLaunch',
    'desktopStartup', 'desktopWindows', 'gatewayRpc', 'readerAttachments', 'actorWork', 'driverWork', 'admissionFailures', 'capabilityFailures']
  const records = Object.fromEntries(keys.map(key => [key, { first: [], recent: [], count: 0 }]))
  const decoder = new StringDecoder('utf8')
  const started = Date.now()
  let pending = '', discardLine = false, oversizedLines = 0
  const accept = line => {
    const parsed = nativeHostPreparationObservations(line)
    for (const key of keys) for (const value of parsed[key] ?? []) {
      const collection = records[key]
      collection.count++
      const observation = { ...value, observedAtMs: Date.now() - started }
      if (collection.first.length < 32) collection.first.push(observation)
      else {
        collection.recent.push(observation)
        if (collection.recent.length > 32) collection.recent.shift()
      }
    }
  }
  return {
    push(bytes) {
      const text = typeof bytes === 'string' ? bytes : decoder.write(bytes)
      let offset = 0
      while (offset < text.length) {
        const end = text.indexOf('\n', offset)
        const part = text.slice(offset, end < 0 ? text.length : end)
        if (!discardLine) {
          if (pending.length + part.length > 32768) {
            pending = ''
            discardLine = true
            oversizedLines++
          } else pending += part
        }
        if (end < 0) break
        if (!discardLine) accept(pending)
        pending = ''
        discardLine = false
        offset = end + 1
      }
    },
    snapshot() {
      return { startedAtMs: started, tailOnly: false, bounded: true, oversizedLines,
        ...Object.fromEntries(keys.map(key => [key,
          [...records[key].first, ...records[key].recent].map(value => ({ ...value,
            ...(value.sections ? { sections: { ...value.sections } } : {}) }))])),
        droppedRecords: Object.fromEntries(keys.map(key => [key,
          records[key].count - records[key].first.length - records[key].recent.length])),
      }
    },
  }
}

/** Passive, bounded diagnostics for owned group fixtures; no frame bodies are retained. */
export async function observeGroupRpc(context, page) {
  const channel = await page.context().newCDPSession(page)
  const pending = new Map()
  const calls = []
  const taskCalls = []
  const workspaceCalls = []
  const taskNotifications = []
  const workspaceMethods = new Set(['thread/list', 'thread/read', 'thread/history/refresh',
    'thread/presence/read', 'thread/goal/status/readMany', 'skills/list', 'mcp/list',
    'tools/catalog', 'runtime.providers.list'])
  const started = Date.now()
  const statuses = new Set(['pending', 'queued', 'running', 'in_progress', 'completed', 'failed', 'interrupted'])
  const notifications = Object.create(null)
  let closedPending = 0
  channel.on('Network.webSocketFrameSent', ({ requestId, response }) => {
    let frame
    try { frame = JSON.parse(response.payloadData) } catch { return }
    if (frame.id === undefined || typeof frame.method !== 'string' || pending.size >= 128) return
    const task = /^(initialize|thread\/(start|creation\/read|resume|metadata\/update)|turn\/start)$/.test(frame.method)
    const workspace = workspaceMethods.has(frame.method)
    if (!task && !workspace && !/^group\/[A-Za-z/]+$/.test(frame.method)) return
    pending.set(`${requestId}:${frame.id}`, { socket: requestId, method: frame.method, at: Date.now(), task, workspace })
  })
  channel.on('Network.webSocketFrameReceived', ({ requestId, response }) => {
    let frame
    try { frame = JSON.parse(response.payloadData) } catch { return }
    if (frame.id === undefined && /^(thread\/started|turn\/(started|completed)|item\/(started|completed)|error)$/.test(frame.method) && taskNotifications.length < 128) {
      const status = frame.params?.turn?.status
      const code = frame.params?.error?.code ?? frame.params?.turn?.error?.code
      taskNotifications.push({ method: frame.method, elapsedMs: Date.now() - started,
        status: statuses.has(status) ? status : null,
        errorCode: typeof code === 'number' ? code : null })
    }
    if (frame.method === 'group/event') {
      const kind = frame.params?.event?.kind
      const key = typeof kind === 'string' && /^[A-Z][A-Za-z]{0,40}$/.test(kind) ? kind : 'invalid'
      if (Object.keys(notifications).length < 64 || Object.hasOwn(notifications, key))
        notifications[key] = (notifications[key] ?? 0) + 1
    }
    const key = `${requestId}:${frame.id}`
    const call = pending.get(key)
    if (!call) return
    pending.delete(key)
    const recorded = call.task ? taskCalls : call.workspace ? workspaceCalls : calls
    if (recorded.length < (call.task || call.workspace ? 64 : 128)) recorded.push({ method: call.method,
      startedAtMs: call.at - started, elapsedMs: Date.now() - call.at,
      ...(call.method === 'turn/start' ? { status: statuses.has(frame.result?.turn?.status) ? frame.result.turn.status : null } : {}),
      errorCode: typeof frame.error?.code === 'number' ? frame.error.code : null,
      error: typeof frame.error?.message === 'string' && /^GROUP_CHAT_[A-Z_]+$/.test(frame.error.message)
        ? frame.error.message : null })
  })
  channel.on('Network.webSocketClosed', ({ requestId }) => {
    for (const [key, call] of pending) {
      if (call.socket !== requestId) continue
      pending.delete(key)
      closedPending++
    }
  })
  context.addCleanup('record owned group RPC observations', async () => {
    await context.writeArtifactJsonInternal('group-rpc-observation.json', {
      observationStartedAtMs: started, calls, taskCalls, workspaceCalls, taskNotifications, notifications, closedPending,
      pending: [...pending.values()].map(({ method, at }) => ({ method, ageMs: Date.now() - at })),
    })
    await channel.detach()
  })
  await channel.send('Network.enable')
}

/** Read the accepted task after a deadline failure; never repeat a creation or turn. */
export async function observePlanTaskReceipt(rpc, { threadId, clientRequestId, clientMessageId, roomId, afterSequence }) {
  if (!clientRequestId && roomId) {
    const conversions = []
    let cursor = afterSequence ?? 0
    for (let page = 0; page < 8; page++) {
      const value = await rpc.request('group/read', { roomId, afterSequence: cursor, limit: 16 }, 15000)
      conversions.push(...value.events.filter(event => event.kind === 'PlanConverted').map(event => event.payload))
      if (value.nextAfterSequence <= cursor || value.nextAfterSequence >= value.observedThrough) break
      cursor = value.nextAfterSequence
      if (page === 7) return { creationIdentityAvailable: false, historyIncomplete: true }
    }
    if (conversions.length !== 1) return { creationIdentityAvailable: false, ambiguous: conversions.length > 1 }
    const conversion = conversions[0]
    if (typeof conversion.clientRequestId !== 'string' || typeof conversion.taskThreadId !== 'string')
      return { creationIdentityAvailable: false }
    clientRequestId = conversion.clientRequestId
    threadId = conversion.taskThreadId
    clientMessageId = `${clientRequestId}-plan`
  }
  if (!threadId) {
    const created = await rpc.request('thread/creation/read', { clientRequestId }, 15000)
    if (created.receipt?.status !== 'ready' || typeof created.receipt?.threadId !== 'string' ||
      created.receipt.thread?.id !== created.receipt.threadId) return { creationReady: false }
    threadId = created.receipt.threadId
  }
  const { thread } = await rpc.request('thread/read', { threadId, limit: 1 }, 15000)
  const { receipt } = await rpc.request('turn/receipt/read', { threadId, clientMessageId }, 15000)
  const statuses = new Set(['pending', 'queued', 'running', 'in_progress', 'completed', 'failed', 'interrupted'])
  return {
    threadMatched: thread?.id === threadId,
    modelIsFixture: [thread?.model, thread?.selectedModel].some(value => value === 'group-fixture' || value === 'fixture/group-fixture'),
    receiptMatched: receipt?.threadId === threadId,
    status: statuses.has(receipt?.status) ? receipt.status : null,
    turnStatuses: (Array.isArray(thread?.turns) ? thread.turns : []).slice(-4)
      .map(turn => statuses.has(turn.status) ? turn.status : null),
  }
}
