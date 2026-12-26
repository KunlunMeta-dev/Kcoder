import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runE2E, requireExecutable, waitFor } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { openOwnedPeerStudioPage } from '../../harness/peer-studio-browser.mjs';
import { observePeerStudioPage, seedPeerStudioPage, sendPeerStudioUi, assertPeerStudioSourceNavigation } from '../../harness/peer-studio-ui.mjs';
import { assertOrdinaryFollowupComposer } from '../../harness/ordinary-followup-composer.mjs';

const A = 'OWNED_STUDIO_A_ORIGINAL', B = 'OWNED_STUDIO_B_ORIGINAL', READY = 'OWNED_STUDIO_MATRIX_READY';
const FOLLOWUP = 'OWNED_STUDIO_A_ORDINARY_FOLLOWUP', FOLLOWUP_DONE = 'OWNED_STUDIO_A_FOLLOWUP_READY';
const TO_B = 'OWNED_STUDIO_A_PEER <b>untrusted literal</b>', TO_A = 'OWNED_STUDIO_B_PEER <img src=x onerror=alert(1)>';
const variantId = process.env.KCODER_E2E_VARIANT_ID;
const minuteCheck = variantId?.endsWith('-60s') === true;
const variant = minuteCheck ? variantId.slice(0, -4) : variantId;
const afterWake = variant === 'peer-settled-reopen';
const failedWake = variant === 'peer-failed-retry';
const manualHistory = variant === 'peer-switch-manual';
const changedHistory = variant === 'peer-changed-history';
const scrollHistory = variant === 'peer-scroll-history';
const toolHistory = variant === 'peer-tool-history';
const duringTool = variant === 'peer-reply-during-tool';
const linkedReply = duringTool || variant === 'peer-linked-reply';
const switchLong = manualHistory || changedHistory || variant === 'peer-switch-long';
const activeWake = variant === 'peer-active-reopen' || afterWake;
const reopen = scrollHistory || activeWake || switchLong || toolHistory || ['peer-reopen', 'peer-wake-reopen', 'peer-long-reopen', 'peer-mid-reopen'].includes(variant);
const wake = activeWake || failedWake || linkedReply || variant === 'peer-wake-reopen';
// The stale-cursor case needs a peer older than the ten restored on open.
const count = scrollHistory ? 6 : changedHistory ? 11 : minuteCheck || toolHistory ? 10 : switchLong ? 2 : variant === 'peer-long-reopen' ? 52 : variant === 'peer-mid-reopen' ? 14 : 4;
const observationMs = minuteCheck ? 60000 : 20000;
// The two seeds and one follow-up precede the passive first peer message.
const lastWakeRequest = 3 + count - 1;
const orderedIndices = Array.from({ length: count }, (_, i) => i);
process.umask(0o077);
await runE2E(import.meta.url, { testId: 'actual-two-studio-react-peer-ui-receipt-source-navigation', tier: 'full-integration',
  modelPolicy: 'Two independent real Chromium HTTP-cookie sessions and Native conversations in one owned profile/workspace. Actual React DOM two-way peer text, original receipt and navigation; deterministic Provider, no autonomous model/cross-target/Windows/Electron claim.' },
async context => {
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN, 'frozen peer candidate');
  const sha256 = createHash('sha256').update(await readFile(binary)).digest('hex');
  assert.equal(sha256, process.env.KCODER_E2E_KCODER_BIN_SHA256);
  const historicalRendererSha = process.env.KCODER_E2E_HISTORICAL_RENDERER_SHA256;
  if (historicalRendererSha) {
    assert.match(historicalRendererSha, /^[a-f0-9]{64}$/);
    assert.ok(process.env.KCODER_E2E_RENDERER_ROOT && path.isAbsolute(process.env.KCODER_E2E_RENDERER_ROOT));
    const index = await readFile(path.join(process.env.KCODER_E2E_RENDERER_ROOT, 'index.html'));
    assert.equal(createHash('sha256').update(index).digest('hex'), historicalRendererSha);
    await context.writeArtifactJson('intentional-historical-renderer.json', { historicalReference: true,
      root: process.env.KCODER_E2E_RENDERER_ROOT, indexSha256: historicalRendererSha,
      purpose: 'Explicit immutable pre-fix regression reference; not evidence that current renderer sources passed.' });
  } else await assertRendererBuildFresh();
  const reverse = { sends: 0, reads: 0, receipts: [], seenBySource: false };
  const model = await startApprovalModelFixture(context, { textOnly: true,
    ...(failedWake ? { httpErrorPrompt: 'OWNED_STUDIO_A_PEER', httpErrorStatus: 503,
      httpErrorMatchLimit: 1, delayedRequestNumbers: [1, 2, 3] } : {}),
    ...(toolHistory ? { responseSteps: peerHistorySteps } : {}),
    ...(linkedReply ? { responseSteps: input => linkedReplySteps(input, reverse, workspace) } : {}),
    textOnlyResponse: ({ requestNumber }) => requestNumber === 2 ? FOLLOWUP_DONE :
      scrollHistory && requestNumber > 3 ? Array.from({length: 25 + requestNumber % 12}, (_, n) =>
        `- Section ${n} — ${'示例文本用于检查换行和滚动位置。'.repeat(3)}`).join(requestNumber % 2 ? '\n\n\n\n' : '\n') : READY,
    delayedRequestNumber: activeWake ? lastWakeRequest : 2, streamDelayMs: activeWake ? 7000 : 350 });
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'peer-studio-studio' });
  const profile = context.pathInState('profile');
  const settings = await context.writeStateJson('profile/settings.json', { active_provider: 'OwnedStudioPeer', credential_store: 'file',
    permission_mode: 'yolo', max_retries: 0, cross_session_messages: { enabled: true, wake_idle: wake,
      ...(reopen ? { max_messages_per_minute: 64, max_source_messages_per_minute: 64 } : {}) },
    auto_memory_enabled: false, auto_tool_memory_enabled: false, session_memory: { enabled: false },
    providers: { OwnedStudioPeer: { api_format: 'openai_chat_completions', authentication: { mode: 'none' }, endpoint: model.baseUrl,
      default_model: 'owned-studio-peer', no_proxy: true, discover_models: false, context_window_tokens: 128000,
      max_output_tokens: 1024, output_headroom_tokens: 1024, capabilities: { text: true, tools: true, reasoning: false } } } });
  const servers = await context.writeStateJson('servers.json', [{ id: 'local', label: 'Owned Studio peer matrix', runtime: 'kcoder',
    transport: 'local', command: binary, workspace, settingsFile: settings }]);
  const gateway = await startGateway(context, { auth: true, workspace, serversFile: servers, kcoderBin: binary,
    peerNotificationDiagnostics: true, env: { KCODER_CONFIG_DIR: profile } });
  const { page: a } = await openOwnedPeerStudioPage(context, gateway, { label: 'peer-studio-a' });
  const { page: b } = await openOwnedPeerStudioPage(context, gateway, { label: 'peer-studio-b' });
  const aWire = observePeerStudioPage(a), bWire = observePeerStudioPage(b);
  try {
    const source = await seedPeerStudioPage(a, aWire, { marker: A, ready: READY, serverId: 'local' });
    const followup = await assertOrdinaryFollowupComposer(context, a, aWire, {
      threadId: source.threadId, prompt: FOLLOWUP, response: FOLLOWUP_DONE,
      expectedConfiguredModel: { model: 'owned-studio-peer', providerId: 'OwnedStudioPeer' } });
    const target = await seedPeerStudioPage(b, bWire, { marker: B, ready: READY, serverId: 'local' });
    assert.notEqual(source.threadId, target.threadId);
    const first = await sendPeerStudioUi(a, aWire, { targetTitle: B, text: TO_B, wake: linkedReply || failedWake });
    const bBubble = b.getByTestId('peer-agent-message').filter({ hasText: TO_B });
    await bBubble.waitFor({ timeout: 20_000 }); assert.equal(await bBubble.locator('b').count(), 0);
    assert.equal(await b.getByTestId('message-user').filter({ hasText: TO_B }).count(), 0);
    await b.screenshot({ path: context.pathInArtifacts('studio-b-peer-plain-text.png'), fullPage: true });
    assert.equal(first.settled.receipt.sourceAddress.threadId, source.threadId);
    assert.equal(first.settled.receipt.targetAddress.threadId, target.threadId);
    if (failedWake) {
      const failure = b.getByTestId('assistant-error-card');
      for (const reload of [false, true]) {
        if (reload) await b.reload({ waitUntil: 'domcontentloaded' });
        await bBubble.waitFor({ timeout: 15000 });
        await failure.waitFor({ timeout: 15000 });
        assert.equal(await bBubble.count(), 1);
        assert.equal(await b.getByTestId('message-user').count(), 1);
        assert.equal(await b.getByTestId('message-user').filter({ hasText: B }).count(), 1);
        assert.equal(await failure.getByTestId('assistant-error-retry').count(), 0);
        assert.equal(await failure.getByTestId('assistant-error-switch-model-retry').count(), 0);
        await failure.getByTestId('assistant-error-details-toggle').click();
        await failure.getByTestId('assistant-error-details').waitFor({ timeout: 5000 });
        assert.match(await failure.innerText(), /其他会话的代理消息触发|message from another session/i);
        assert.equal(model.requests.length, 4);
      }
      assert.equal(bWire.filter(row => row.method === 'turn/start').length, 1);
      return { failedWake: true, originalReceipt: true, verifiedAfterReload: true, modelRequests: model.requests.length };
    }
    if (linkedReply) {
      if (duringTool) {
        await a.getByTestId('chat-message-input').fill('OWNED_WAITING_TOOL');
        await a.getByTestId('send-message-button').click();
      }
      await waitFor(() => reverse.receipts.at(-1)?.status === 'applied' || reverse.failure, 40000, 'original reverse receipt');
      assert.equal(reverse.failure, undefined);
      assert.equal(reverse.sends, 1);
      assert.equal(reverse.receipts[0].replyToMessageId, first.settled.receipt.messageId);
      assert.equal(new Set(reverse.receipts.map(r => r.messageId)).size, 1);
      const answer = a.getByTestId('peer-agent-message').filter({hasText:TO_A});
      await answer.waitFor({timeout:15000});
      await waitFor(() => reverse.seenBySource, 20000, 'source provider saw actual inbound message');
      if (duringTool) {
        assert.equal(reverse.sourceToolCalls, 1);
        assert.equal(reverse.firstRequestAfterToolSawReply, true);
        assert.ok(reverse.queuedDuringTool);
      }
      await a.getByTestId('message-assistant').filter({hasText:'OWNED_REPLY_CONSUMED'}).waitFor();
      const requests = model.requests.length;
      await a.reload({waitUntil:'domcontentloaded'});
      await answer.waitFor({timeout:15000});
      assert.equal(await answer.count(), 1);
      assert.equal(model.requests.length, requests);
      return { linkedReply: true, originalReceipt: true, noReadSession: true };
    }
    if (reopen) {
      const expected = [TO_B];
      const replies = [];
      if (switchLong) {
        for (let turn = 0; turn < (changedHistory ? 101 : manualHistory ? 51 : 25); turn++) {
          const boundary = bWire.length;
          await b.getByTestId('chat-message-input').fill('OWNED_BETWEEN_PEERS_' + turn);
          await b.getByTestId('send-message-button').click();
          await waitFor(() => bWire.slice(boundary).some(row =>
            row.method === 'turn/completed' && row.threadId === target.threadId), 15000, 'between-peer turn settled');
        }
        await b.getByTestId('send-message-button').waitFor({state:'visible', timeout:10000});
        if (manualHistory) {
          await a.reload({waitUntil:'domcontentloaded'});
          await a.getByTestId('message-user').filter({hasText:A}).waitFor({timeout:15000});
        }
      }
      for (let i = 1; i < count; i++) {
        if (toolHistory && i === count - 1) {
          // Leave just one peer on the latest page. Older rows span real tool turns.
          for (let turn = 0; turn < 25; turn++) {
            const start = bWire.length;
            await b.getByTestId('chat-message-input').fill('OWNED_TOOL_TURN_' + turn);
            await b.getByTestId('send-message-button').click();
            await waitFor(() => bWire.slice(start).some(row => row.method === 'turn/completed' &&
              row.threadId === target.threadId && row.status === 'completed'), 15000, 'history tool turn');
          }
          await b.getByTestId('send-message-button').waitFor({state:'visible', timeout:10000});
        }
        if (scrollHistory) {
          for (let turn = 0; turn < [0, 0, 2, 2, 1, 4][i]; turn++) {
            const start = bWire.length;
            await b.getByTestId('chat-message-input').fill(`OWNED_SCROLL_${i}_${turn}`);
            await b.getByTestId('send-message-button').click();
            await waitFor(() => bWire.slice(start).some(row => row.method === 'turn/completed' &&
              row.threadId === target.threadId && row.status === 'completed'), 15000, 'long reply before peer');
          }
        }
        const marker = `OWNED_NEW_PEER_${String(i).padStart(3, '0')}`;
        const text = scrollHistory ? marker + ' 代理消息检查滚动。'.repeat([0, 79, 147, 223, 168, 271][i]) : marker;
        const boundary = bWire.length;
        const sent = await sendPeerStudioUi(a, aWire, { targetTitle: B, text, wake,
          expectedAddress: first.settled.receipt.targetAddress });
        expected.push(text);
        assert.equal(sent.settled.receipt.status, 'applied');
        if (activeWake && i === count - 1) await waitFor(() => model.requests.length === lastWakeRequest, 15000, 'last wake started');
        else if (wake) await waitFor(() => bWire.slice(boundary).some(row =>
          row.method === 'turn/completed' && row.threadId === target.threadId), 25_000, 'target wake finished');
      }
      for (const page of [a,b]) page.on('websocket', socket => {
        const reads = new Map();
        socket.on('framesent', ({payload}) => {
          const request = JSON.parse(String(payload));
          if (['thread/read', 'thread/read/indexed'].includes(request.method) && request.params.threadId === target.threadId)
            reads.set(request.id, { method:request.method, earlier:Boolean(request.params.beforeCursor) });
        });
        socket.on('framereceived', ({payload}) => {
          const response = JSON.parse(String(payload));
          if (!reads.has(response.id)) return;
          const { messages = [], rangeStart, rangeEnd, hasMoreBefore } = response.result ?? {};
          replies.push({ page:page === a ? 'sender' : 'recipient', ...reads.get(response.id), rangeStart, rangeEnd, hasMoreBefore,
            roles:messages.map(m => m.role), peers:messages.filter(m => m.role === 'peer_agent').map(m => expected.indexOf(m.content)) });
          reads.delete(response.id);
        });
      });
      let before = model.requests.length;
      if (activeWake) {
        await a.getByTestId('sidebar-task-title').filter({ hasText:B }).first().click();
        const activeSeen = new Set();
        try {
          await a.getByTestId('peer-agent-message').filter({ hasText:expected.at(-1) }).waitFor({timeout: 5000});
          await a.getByTestId('desktop-workbench-content').hover();
          await waitFor(async () => {
            for (const text of await a.getByTestId('peer-agent-message').allTextContents())
              activeSeen.add(expected.findIndex(value => text.includes(value)));
            if (await a.getByTestId('message-user').filter({hasText:B}).isVisible() && activeSeen.size === count) return true;
            await a.mouse.wheel(0, -260);
            return false;
          }, 4000, 'all earlier messages accessible during an active wake');
          assert.deepEqual([...activeSeen].sort((a,b) => a - b), orderedIndices);
        } finally {
          await a.screenshot({path: context.pathInArtifacts('active-reopen.png')});
          const viewport = await a.getByTestId('desktop-workbench-content').evaluate(el => ({
            top:el.scrollTop, height:el.clientHeight, total:el.scrollHeight,
            indices: [...el.querySelectorAll('[data-index]')].map(node => node.dataset.index)
          }));
          await context.writeArtifactJson('active-reopen.json', {replies, viewport,
            peerRows:activeSeen.size, original: await a.getByTestId('message-user').count()});
        }
        await waitFor(() => bWire.filter(row => row.method === 'turn/completed' &&
          row.threadId === target.threadId).length >= count, 15000, 'last wake completed');
        if (afterWake) {
          const snapshots = [];
          const scroll = a.getByTestId('desktop-workbench-content');
          try {
            // Sample again after the live tail is replaced and the list is remeasured.
            const started = performance.now();
            for (const ms of [0, 500, 2000, 5000, 20000, ...(minuteCheck ? [40000, 60000] : [])]) {
              await waitUntilElapsed(started, ms);
              const viewport = await scroll.evaluate(el => ({
                top: el.scrollTop, height: el.clientHeight, total: el.scrollHeight,
                indices: [...el.querySelectorAll('[data-index]')].map(node => node.dataset.index),
              }));
              const messages = await a.getByTestId('peer-agent-message').allTextContents();
              const peers = messages.map(text => expected.findIndex(value => text.includes(value)));
              snapshots.push({ ms, elapsedMs: Math.floor(performance.now()-started), viewport, peers, original: await a.getByTestId('message-user').filter({hasText:B}).count() });
            }
            await scroll.hover();
            await a.mouse.wheel(0, -3000);
            await waitFor(async () => await a.getByTestId('message-user').filter({hasText:B}).isVisible(),
              3500, 'original user message after the last reply settles');
            for (const row of snapshots) {
              if (row.viewport.total <= row.viewport.height) assert.deepEqual(row.peers, orderedIndices);
            }
            if (minuteCheck) await verifyPeerWalk(a, expected, context);
          } finally {
            await context.writeArtifactJson('settled-wake.json', { snapshots, replies });
            await a.screenshot({ path: context.pathInArtifacts('settled-wake.png') });
          }
        }
      }
      await b.bringToFront();
      if (switchLong && !changedHistory) {
        await b.getByTestId('sidebar-task-title').filter({hasText:A}).first().click();
        await b.getByTestId('message-user').filter({hasText:A}).waitFor({timeout:15000});
        await b.getByTestId('sidebar-task-title').filter({hasText:B}).first().click();
      } else await b.reload({ waitUntil:'domcontentloaded' });
      const bubbles = b.getByTestId('peer-agent-message');
      await bubbles.filter({hasText:expected.at(-1)}).waitFor({ timeout: 15_000 });
      const previous = b.getByTestId('load-older-runtime-transcript-button');
      const original = b.getByTestId('message-user').filter({ hasText:B });
      const scroller = b.getByTestId('desktop-workbench-content');
      const seen = new Set();
      const scrolls = [];
      try {
        if (scrollHistory) await verifyUpwardPeerScroll(b, scroller, expected, context);
        if (toolHistory) {
          // Resolving the workspace can supersede an initial read. Check the
          // most recent window separately from the later export and DOM rows.
          const windows = replies.filter(row => row.page === 'recipient');
          const restored = windows.slice(windows.findLastIndex(row => !row.earlier))
            .flatMap(row => row.peers);
          await b.getByTestId('task-feedback-button').click();
          const [download] = await Promise.all([b.waitForEvent('download', {timeout:15000}),
            b.getByTestId('task-feedback-export-button').click()]);
          const file = context.pathInState('owned-peer-feedback.zip');
          await download.saveAs(file);
          const JSZip = createRequire(new URL('../../../renderer/package.json', import.meta.url))('jszip');
          const zip = await JSZip.loadAsync(await readFile(file));
          const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
          await context.writeArtifactJson('peer-feedback.json', { restored, warnings:manifest.warnings });
          assert.deepEqual(manifest.warnings, []);
          const { conversation } = JSON.parse(await zip.file('context/task.json').async('string'));
          assert.deepEqual(conversation.messages.filter(m => m.peerAgent !== undefined).map(m => m.content), expected);
          assert.equal(conversation.messages.filter(m => m.content.startsWith('OWNED_TOOL_RESULT_')).length, 25);
          assert.deepEqual(restored.sort((a,b) => a-b), orderedIndices);
          await b.getByTestId('task-feedback-cancel-button').click();
        }
        if (changedHistory) {
          const restored = replies.filter(row => row.page === 'recipient');
          const firstWindow = restored.slice(restored.findLastIndex(row => !row.earlier));
          assert.equal(firstWindow[0].rangeEnd - firstWindow.at(-1).rangeStart, 200);
          assert.equal(firstWindow.at(-1).hasMoreBefore, true);
          const boundary = bWire.length;
          await b.getByTestId('chat-message-input').fill('OWNED_ADDED_AFTER_PAGE_READ');
          await b.getByTestId('send-message-button').click();
          await waitFor(() => bWire.slice(boundary).some(row => row.method === 'turn/completed' &&
            row.threadId === target.threadId), 15000, 'newer turn invalidated the old history cursor');
          assert.equal(model.requests.length, ++before);
        }
        if (switchLong || afterWake || minuteCheck) {
          const started = performance.now();
          for (const ms of minuteCheck ? [0, 20000, 40000, 60000] : [observationMs]) {
            await waitUntilElapsed(started, ms);
            const mounted = (await bubbles.allTextContents()).map(text => expected.findIndex(value => text.includes(value)));
            scrolls.push({ ms, elapsedMs: Math.floor(performance.now()-started), mounted });
          }
          await b.screenshot({path:context.pathInArtifacts(`after-${observationMs / 1000}s.png`)});
        }
        if (changedHistory) {
          await previous.click({timeout:5000});
          await previous.waitFor({state:'detached', timeout:5000});
          // An explicit click should reveal the first page without a second gesture.
          await waitFor(async () => scroller.evaluate(el => {
            const first = el.querySelector('[data-testid="message-user"]');
            const rect = first?.getBoundingClientRect(), bounds = el.getBoundingClientRect();
            return first?.textContent.includes('OWNED_STUDIO_B_ORIGINAL') &&
              rect.top >= bounds.top && rect.bottom <= bounds.bottom;
          }),
            5000, 'newly loaded page shown immediately after clicking history');
          scrolls.push({ afterManualLoad: await scroller.evaluate(el => ({
            top: el.scrollTop, height: el.clientHeight, total: el.scrollHeight,
            firstMounted: el.querySelector('[data-index]')?.dataset.index,
          })), originalMounted: await original.count() });
          await b.screenshot({path:context.pathInArtifacts('after-history-click.png')});
          await original.waitFor({timeout:5000});
          const firstPeer = bubbles.filter({hasText:TO_B});
          await firstPeer.waitFor({timeout:5000});
          assert.ok(await firstPeer.evaluate(node => {
            const rect = node.getBoundingClientRect();
            return rect.top >= 0 && rect.bottom <= innerHeight;
          }), 'first peer is on screen after loading the earlier page');
        }
        await scroller.hover();
        await waitFor(async () => {
          const metrics = await scroller.evaluate(el => [el.scrollHeight, el.scrollTop, el.clientHeight]);
          scrolls.push({ metrics });
          const bottom = metrics[0] - metrics[1] <= metrics[2] + 2;
          if (!bottom) await b.mouse.wheel(0, 5000);
          return bottom;
        }, 5000, 'initial conversation bottom');
        await waitFor(async () => {
          const observation = await scroller.evaluate(el => {
            const bounds = el.getBoundingClientRect();
            const intersects = node => node && node.getBoundingClientRect().bottom > bounds.top &&
              node.getBoundingClientRect().top < bounds.bottom;
            return { top: Math.round(el.scrollTop), height: el.clientHeight,
              previous: Boolean(intersects(el.querySelector('[data-testid="load-older-runtime-transcript-button"]'))),
              peers: [...el.querySelectorAll('[data-testid="peer-agent-message"]')].filter(intersects).map(node => node.textContent) };
          });
          const indices = observation.peers.map(text => expected.findIndex(value => text.includes(value)));
          for (const index of indices) seen.add(index);
          scrolls.push({ top: observation.top, indices, previous: observation.previous });
          if (observation.previous && (!switchLong || manualHistory) && await previous.isEnabled()) await previous.click();
          else if (observation.top === 0 && await original.count()) return true;
          else await b.mouse.wheel(0, -Math.round(observation.height * 0.55));
          return false;
        }, 15000, 'reaching the first user message by scrolling up');
        await original.waitFor({ timeout: 10_000 });
        assert.deepEqual([...seen].sort((a, b) => a - b), expected.map((_, i) => i));
        if (toolHistory) {
          // Inspect without scrolling first: a scroll-only walk misses rows
          // removed from the document while the reader is at the bottom.
          await checkPeerHistoryControls(b, expected, context);
          await verifyPeerWalk(b, expected, context);
          assert.equal(model.requests.length, 3 + 2 * 25);
        } else if (minuteCheck) {
          const restored = replies.filter(row => row.page === 'recipient' && row.rangeStart != null);
          assert.deepEqual([...restored].sort((x,y) => x.rangeStart - y.rangeStart).flatMap(row => row.peers), orderedIndices);
          if (!switchLong) assert.equal(restored.flatMap(row => row.roles).filter(role => role === 'assistant').length, wake ? count : 1);
        } else if (!switchLong && !scrollHistory) assert.equal(await b.getByTestId('message-assistant').filter({hasText:READY}).count(), wake ? count : 1);
        assert.equal(model.requests.length, before);
      } finally {
        await context.writeArtifactJson('peer-reopen.json', { expected:expected.length, visible:seen.size, scrolls,
          original: await original.count(), requestsBefore:before, requestsAfter:model.requests.length, replies });
      }
      return { originalUser:true, peers:expected.length, wake };
    }
    await assertPeerStudioSourceNavigation(b, bWire, bBubble, { sourceAddress: first.settled.receipt.sourceAddress,
      sourceMarker: A, serverId: 'local' });
    await b.screenshot({ path: context.pathInArtifacts('studio-b-original-source-navigation.png'), fullPage: true });
    await b.goto(target.url, { waitUntil: 'domcontentloaded' });
    await b.getByTestId('message-user').filter({ hasText: B }).waitFor();
    const back = await sendPeerStudioUi(b, bWire, { targetTitle: A, text: TO_A, expectedAddress: first.settled.receipt.sourceAddress });
    const aBubble = a.getByTestId('peer-agent-message').filter({ hasText: TO_A });
    await aBubble.waitFor({ timeout: 20_000 }); assert.equal(await aBubble.locator('img').count(), 0);
    assert.equal(await a.getByTestId('message-user').filter({ hasText: TO_A }).count(), 0);
    assert.equal(model.requests.length, 3, 'Two original seeds plus one explicit ordinary followup are the only Provider turns');
    await a.screenshot({ path: context.pathInArtifacts('studio-a-peer-original-receipt.png'), fullPage: true });
    await context.writeArtifactJson('actual-studio-studio-assertions.json', { actualReactChromium: true, actualHttpLogin: true,
      independentBrowserProfiles: true, independentNativeConversations: true, syntheticClientSubjects: false,
      binarySha256: sha256, source: first.settled.receipt.sourceAddress, destination: first.settled.receipt.targetAddress,
      messageIds: [first.settled.receipt.messageId, back.settled.receipt.messageId], twoOriginalReceiptsApplied: true,
      sourceNavigationReadsOriginal: true, sourceNavigationCreatesSessionOrTurn: false, peerMarkupMounted: false,
      providerRequests: model.requests.length, ordinarySameThreadFollowup: true,
      composerMaximumYShiftPx: followup.maximumYShiftPx, composerMaximumHeightShiftPx: followup.maximumHeightShiftPx,
      ordinaryFollowupQueueInsertions: followup.insertedQueueNodes.length,
      autonomousModelBehaviorProven: false, crossTargetProven: false });
    return { realStudioToStudioDom: true, originalReceiptsApplied: 2, originalSourceNavigation: true };
  } finally {
    if (linkedReply) await context.writeArtifactJson('peer-linked-reply.json', reverse);
    await context.writeArtifactJson('studio-a-wire.json', aWire); await context.writeArtifactJson('studio-b-wire.json', bWire);
    await a.screenshot({ path: context.pathInArtifacts('studio-a-final.png'), fullPage: true }).catch(() => {});
    await b.screenshot({ path: context.pathInArtifacts('studio-b-final.png'), fullPage: true }).catch(() => {});
  }
});

function linkedReplySteps({requestNumber, body}, state, workspace) {
  const finish = (content, delayMs = 0) => [{ delayMs, delta: { role: 'assistant', content }, finishReason: 'stop' }];
  const tool = (name, id, args, delayMs = 0) => [{ delayMs, delta: { role: 'assistant', tool_calls: [
    { index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ] }, finishReason: 'tool_calls' }];
  if (requestNumber <= 3) return finish(requestNumber === 2 ? FOLLOWUP_DONE : READY, 350);
  const rows = body.messages.flatMap(row => {
    const content = typeof row.content === 'string' ? row.content :
      Array.isArray(row.content) ? row.content.map(p => p.text ?? '').join('\n') : '';
    return content.split('\n').flatMap(line => {
      try {
        const ref = JSON.parse(line);
        return ref.kind === 'untrusted_peer_agent_reference' ? [ref] : [];
      } catch { return []; }
    });
  });
  const received = rows.some(row => row.text === TO_A);
  if (duringTool && JSON.stringify(body.messages).includes('OWNED_WAITING_TOOL')) {
    const result = body.messages.find(row => row.role === 'tool' && row.tool_call_id === 'owned-wait');
    if (!result && !state.sourceToolCalls) {
      state.sourceToolCalls = 1;
      return tool('bash', 'owned-wait', {command:'printf ready > peer-ready.txt; sleep 4; printf done > peer-done.txt; printf OWNED_TOOL_DONE'});
    }
    if (result && state.firstRequestAfterToolSawReply === undefined) {
      state.firstRequestAfterToolSawReply = received;
      state.toolDoneSeenAt = Date.now();
    }
    if (!received) return finish('OWNED_MISSED_BOUNDARY');
  }
  if (received) {
    state.seenBySource = true;
    state.sourceReceivedAt = Date.now();
    return finish('OWNED_REPLY_CONSUMED');
  }
  const inbound = rows.find(row => row.text === TO_B);
  if (!inbound?.sourceAddress || !inbound?.messageId) {
    state.failure = 'missing-original';
    return finish('OWNED_NO_ORIGINAL');
  }
  if (!state.sends) {
    state.sends++;
    const frames = tool('SendSessionMessage', 'owned-reverse-send', { targetThreadId: inbound.sourceThreadId,
      targetAddress: inbound.sourceAddress, replyToMessageId: inbound.messageId, text: TO_A });
    if (duringTool) frames[0].ready = () => existsSync(path.join(workspace, 'peer-ready.txt'));
    return frames;
  }
  const result = body.messages.findLast(m => m.role === 'tool');
  const line = String(result?.content).split('\n').find(value => value.includes('{')) ?? '';
  let value;
  try { value = JSON.parse(line.slice(line.indexOf('{'), line.lastIndexOf('}') + 1)); } catch { /* optional structured rejection */ }
  const receipt = value?.receipt ?? value;
  if (!receipt?.messageId || !receipt?.status) {
    state.failure = receipt?.code ?? 'receipt-unavailable';
    return finish('OWNED_UNCONFIRMED');
  }
  if (duringTool && !state.receipts.length) state.queuedDuringTool = receipt.status === 'queued' &&
    existsSync(path.join(workspace, 'peer-ready.txt')) && !existsSync(path.join(workspace, 'peer-done.txt'));
  state.receipts.push({ messageId: receipt.messageId, replyToMessageId: receipt.replyToMessageId,
    status: receipt.status, reasonCode: receipt.reasonCode, time: Date.now() });
  if (receipt.status === 'applied') return finish('OWNED_REPLY_SENT');
  if (!['queued', 'delivering'].includes(receipt.status) || state.reads >= 12) {
    state.failure = receipt.status;
    return finish('OWNED_UNSETTLED');
  }
  return tool('GetSessionMessageReceipt', 'owned-reverse-check-' + ++state.reads,
    {messageId: state.receipts[0].messageId}, 1000);
}

function peerHistorySteps({ requestNumber, body }) {
  const last = body.messages.at(-1);
  if (requestNumber > 3 && last.role !== 'tool') {
    assert.ok(requestNumber <= 52);
    return [{ delta: { role: 'assistant', tool_calls: [{
      index: 0, id: 'owned-peer-call-' + requestNumber, type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command: 'printf OWNED_PEER_OK' }) },
    }] } }, { finishReason: 'tool_calls' }];
  }
  const content = requestNumber > 3 ? 'OWNED_TOOL_RESULT_' + requestNumber : requestNumber === 2 ? FOLLOWUP_DONE : READY;
  return [{ delta: { role: 'assistant', content }, delayMs: requestNumber <= 3 ? 350 : 0 }, { finishReason: 'stop' }];
}

async function checkPeerHistoryControls(page, expected, context) {
  const scroller = page.getByTestId('desktop-workbench-content');
  const cards = scroller.getByTestId('peer-agent-message');
  const visible = index => cards.nth(index).evaluate(node => {
    const bounds = node.closest('[data-testid="desktop-workbench-content"]').getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
  });
  const indices = async () => (await cards.allTextContents()).map(text =>
    expected.findIndex(value => text.includes(value)));
  await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await waitFor(async () => scroller.evaluate((el, latest) =>
    Math.abs(el.scrollTop + el.clientHeight - el.scrollHeight) < 2 &&
    [...el.querySelectorAll('[data-testid="peer-agent-message"]')].at(-1)?.textContent.includes(latest),
  expected.at(-1)), 5000, 'settled bottom');
  const mounted = await indices();
  await context.writeArtifactJson('peer-mounted-at-bottom.json', { mounted });
  assert.deepEqual(mounted, orderedIndices);
  await cards.last().getByTestId('peer-message-previous').click();
  await waitFor(() => visible(expected.length - 2), 5000, 'previous peer above the tool turns');
  await page.screenshot({path: context.pathInArtifacts('previous-peer-in-view.png')});
  await cards.nth(expected.length - 2).getByTestId('peer-message-next').click();
  await waitFor(() => visible(expected.length - 1), 5000, 'next peer at the end');
  assert.deepEqual(await indices(), orderedIndices);
  await scroller.hover();
  await page.mouse.wheel(0, -100000);
  await waitFor(() => visible(0), 5000, 'manual scroll takes over after a peer jump');
}

async function waitUntilElapsed(started, ms) {
  while (performance.now() - started < ms) {
    await new Promise(resolve => setTimeout(resolve, Math.ceil(ms - (performance.now() - started))));
  }
}

async function verifyPeerWalk(page, expected, context) {
  const scroller = page.getByTestId('desktop-workbench-content');
  const seen = new Map();
  await scroller.hover();
  await waitFor(async () => {
    const rows = await scroller.evaluate(el => {
      const bounds = el.getBoundingClientRect();
      return [...el.querySelectorAll('[data-testid="peer-agent-message"]')].filter(node => {
        const rect = node.getBoundingClientRect();
        return rect.bottom > bounds.top && rect.top < bounds.bottom;
      }).map(node => [Number(node.closest('[data-index]').dataset.index), node.textContent]);
    });
    for (const [index, text] of rows) seen.set(index, expected.findIndex(value => text.includes(value)));
    if (seen.size >= expected.length) return true;
    await page.mouse.wheel(0, 280);
    return false;
  }, 8000, 'each peer visible after the full idle interval');
  const peers = [...seen].sort(([x], [y]) => x - y).map(([, peer]) => peer);
  await context.writeArtifactJson('settled-peer-order.json', { peers });
  assert.deepEqual(peers, orderedIndices);
}


async function verifyUpwardPeerScroll(page, scroller, expected, context) {
  const samples = [];
  const seen = new Set();
  await scroller.hover();
  try {
    for (let step = 0; step < 160; step++) {
      const sample = await scroller.evaluate(async el => {
        for (let i = 0; i < 4; i++) await new Promise(resolve => requestAnimationFrame(resolve));
        const viewport = el.getBoundingClientRect();
        const cards = [...el.querySelectorAll('[data-testid="peer-agent-message"]')].map(node => {
          const box = node.getBoundingClientRect();
          return { y: Math.round(box.top - viewport.top), height: Math.round(box.height) };
        });
        return { top: el.scrollTop, total: el.scrollHeight, height: el.clientHeight, cards };
      });
      samples.push(sample);
      assert.equal(sample.cards.length, expected.length);
      sample.cards.forEach(({y, height}, i) => {
        if (y < sample.height && y + height > 0) seen.add(i);
      });
      if (!sample.top) break;
      await page.mouse.wheel(0, -Math.floor(sample.height * 0.32));
    }
    assert.equal(samples.at(-1).top, 0);
    assert.equal(seen.size, expected.length);
    const heights = samples.map(sample => sample.total);
    assert.ok(Math.max(...heights) - Math.min(...heights) < samples[0].height / 2,
      'Scrolling through a settled conversation should not move the scrollbar by half a viewport');
  } finally {
    await context.writeArtifactJson('upward-peer-scroll.json', { samples, seen: [...seen] });
  }
}
