// Loaded only by the owned, ordinary Windows desktop actor after package verification.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { win32 } from 'node:path';
import { initializeRpc } from './rpc.mjs';
import {
  exerciseGroupPauseContinuity, groupContinuityCapabilities,
  groupContinuityModel, groupContinuityResponseScript,
} from './group-pause-continuity.mjs';

const methods = new Set(['initialize', 'group/list', 'group/validate', 'group/create', 'group/start',
  'group/read', 'group/call/process.read', 'group/message/send', 'group/pause', 'group/resume']);

// Keep the page's authentication entirely within its original document.
async function openRoomSocket(workspace) {
  if (location.protocol !== 'http:' || location.hostname !== '127.0.0.1' || window.ownedRoomProbe) return false;
  const token = document.querySelector('meta[name="kcoder-rpc-token"]')?.content;
  if (!token) return false;
  const url = new URL('/rpc', location.href);
  url.protocol = 'ws:';
  url.search = new URLSearchParams({ token, server: 'local', workspace, purpose: 'group', channelObserver: 'none' });
  const socket = new WebSocket(url);
  const pending = new Map();
  let serial = 0;
  socket.onmessage = ({ data }) => {
    const response = JSON.parse(data);
    if (!response.method && pending.has(response.id)) pending.get(response.id)(response);
  };
  socket.onclose = () => {
    for (const settle of pending.values()) settle({ disconnected: true });
  };
  window.ownedRoomProbe = {
    close() { socket.close(); },
    request(method, params) {
      const id = ++serial;
      return new Promise(resolve => {
        const timer = setTimeout(() => settle({ timedOut: true }), 5000);
        const settle = value => {
          clearTimeout(timer);
          pending.delete(id);
          resolve(value);
        };
        pending.set(id, settle);
        socket.send(JSON.stringify({ jsonrpc: '2.0', method, params, id }));
      });
    },
  };
  return new Promise(resolve => {
    const timer = setTimeout(() => { socket.close(); resolve(false); }, 4800);
    socket.onopen = () => { clearTimeout(timer); resolve(true); };
    socket.onerror = () => { clearTimeout(timer); resolve(false); };
  });
}

function groupProvider(report, script) {
  return createServer(async (req, res) => {
    res.on('error', () => res.destroy());
    if (req.method === 'HEAD') return res.writeHead(204).end();
    if (req.method !== 'POST') return res.writeHead(404).end();
    const requestNumber = ++report.posts;
    try {
      assert.ok(requestNumber <= 8);
      assert.equal(req.url, '/v1/chat/completions');
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        assert.ok(bytes <= 2 * 1024 * 1024);
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(body.model, groupContinuityModel);
      const steps = script.steps({ body, requestNumber });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.flushHeaders();
      for (const step of steps) {
        if (step.ready && !step.ready()) return;
        const payload = { id: 'owned-' + requestNumber, object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000), model: groupContinuityModel,
          choices: [{ index: 0, delta: step.delta ?? {}, finish_reason: step.finishReason ?? null }] };
        res.write('data: ' + JSON.stringify(payload) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    } catch {
      report.unexpectedRequests++;
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
}

async function inspectInterruptedMember(page, poll, { memberId, callId, pendingText }, report) {
  report.phase = 'show-original-member';
  const isOpen = () => page.evaluate(() => document.querySelector('[data-testid="group-chat-more"]')?.open);
  if (!await isOpen()) await page.click('group-chat-more-toggle');
  await page.click('group-member-process-' + memberId);
  await page.wait('group-member-conversation');
  report.phase = 'select-original-member-call';
  await poll(() => page.evaluate(id => {
    const picker = document.querySelector('[data-testid="group-member-conversation"] select');
    if (!picker || ![...picker.options].some(option => option.value === id)) return false;
    picker.value = id;
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, callId), Date.now() + 7000, 'owned call selector');
  report.phase = 'read-interrupted-member-text';
  await poll(() => page.evaluate((id, expected) => {
    const call = document.querySelector('[data-testid="group-member-conversation"] [data-message-id="' + CSS.escape(id) + '"]');
    if (!call) return false;
    for (const name of ['final-processing-toggle', 'process-activity-toggle']) {
      for (const button of call.querySelectorAll('[data-testid="' + name + '"][aria-expanded="false"]')) {
        button.click();
      }
    }
    const status = call.querySelector('[data-testid="turn-process-status"]')?.textContent?.trim();
    return ['Interrupted', '已中断'].includes(status) && call.innerText.includes(expected);
  }, callId, pendingText), Date.now() + 12000, 'original interrupted proposal and terminal status');
  await page.click('group-member-conversation-back');
  await page.wait('group-chat-messages');
  if (await isOpen()) await page.click('group-chat-more-toggle');
  report.checks.interruptedTextInStudio = true;
}

export function createColdGroupFixture(report, { leaveRunning = false } = {}) {
  const script = groupContinuityResponseScript();
  report.modelRequests = script.requests;
  report.checkpoints = [];
  return {
    provider: groupProvider(report, script),
    settings: endpoint => ({
      active_provider: groupContinuityModel, model: groupContinuityModel, credential_store: 'file',
      max_retries: 0, auto_memory_enabled: false, session_memory: { enabled: false },
      group_chat: { enabled: true, auto_adopt_decisions: false },
      providers: { [groupContinuityModel]: { api_format: 'openai_chat_completions',
        authentication: { mode: 'none' }, endpoint, default_model: groupContinuityModel,
        context_window_tokens: 128000, max_output_tokens: 4096, output_headroom_tokens: 4096,
        discover_models: false, no_proxy: true } },
    }),
    async exercise(workspace, withDesktop, poll) {
      let current;
      let postsBeforeRestart;
      const connect = async label => {
        const run = report.desktop.length + 1;
        report.phase = 'launch-' + run;
        let finish, ready, failed;
        const released = new Promise(resolve => { finish = resolve; });
        const attached = new Promise((resolve, reject) => { ready = resolve; failed = reject; });
        const ended = withDesktop(async page => {
          current = page;
          report.phase = 'attach-' + run;
          assert.equal(await page.evaluate(openRoomSocket, workspace), true);
          const rpc = {
            async request(method, params) {
              assert.ok(methods.has(method));
              const frame = await page.evaluate((name, values) =>
                window.ownedRoomProbe.request(name, values), method, params);
              if (frame?.error || !frame?.result) {
                report.rpcFailure = { method, code: Number.isSafeInteger(frame?.error?.code) ? frame.error.code : null,
                  timedOut: frame?.timedOut === true, closed: frame?.disconnected === true };
                throw new Error('Cold group RPC was not confirmed');
              }
              return frame.result;
            },
          };
          const initial = await initializeRpc(rpc, label, groupContinuityCapabilities);
          assert.equal(initial.serverInfo.name, 'kcoder-app-server');
          for (const name of Object.keys(groupContinuityCapabilities))
            assert.equal(initial.capabilities.experimental[name], true);
          const list = await rpc.request('group/list', {});
          assert.equal(win32.normalize(list.workspacePath).toLowerCase(), win32.normalize(workspace).toLowerCase());
          assert.equal(list.unavailable, 0);
          assert.equal(list.rooms.length, run - 1);
          report.phase = run === 1 ? 'group-initial' : 'group-restoring';
          ready(rpc);
          await released;
          if (!leaveRunning || run !== 1) {
            await page.evaluate(() => { window.ownedRoomProbe.close(); delete window.ownedRoomProbe; });
          }
        });
        // A clean process exit can also precede attachment. A settled attachment
        // ignores this rejection and its owner awaits the real exit in close().
        void ended.then(() => failed(new Error('Desktop exited before attach')), failed);
        const rpc = await attached;
        return { rpc, close: async () => { finish(); await ended; current = undefined; } };
      };
      const result = await exerciseGroupPauseContinuity({
        connect,
        leaveRunning,
        waitFor: (read, timeout, stage) => poll(read, Date.now() + timeout, stage),
        resumeFromPage: async () => {
          report.phase = 'resume-in-studio';
          await poll(() => current.evaluate(() => {
            const choices = [...document.querySelectorAll('[data-testid="group-chat-room-controls"] aside button')]
              .filter(button => button.getClientRects().length && !button.disabled &&
                ['继续', 'Resume'].includes(button.innerText.trim()));
            if (choices.length !== 1) return false;
            choices[0].click();
            return true;
          }), Date.now() + 12000, 'single enabled resume button');
          report.checks.resumedInStudio = true;
        },
        replaceConnection: async () => {
          assert.equal(report.desktop.length, 1);
          assert.equal(report.desktop[0].exitCode, 0);
          assert.equal(report.desktop[0].forcedStop, undefined);
        },
        checkpoint: async (stage, data, interrupted) => {
          report.phase = stage;
          report.checkpoints.push({ stage, posts: report.posts, through: data[stage].lastSequence });
          if (stage === 'paused' || stage === 'running') postsBeforeRestart = report.posts;
          if (stage === 'reconnected') {
            assert.equal(report.posts, postsBeforeRestart);
            assert.notEqual(report.desktop[0].pid, report.desktop[1].pid);
            await current.click('group-chat-button');
            await current.wait('group-chat-workspace');
            const id = data.reconnected.roomId;
            await current.wait('group-chat-room-pin-' + id);
            assert.equal(await current.evaluate(room => {
              const pin = document.querySelector('[data-testid="' + CSS.escape('group-chat-room-pin-' + room) + '"]');
              const button = pin?.closest('li')?.querySelector('button.group-chat-room-choice');
              if (!button) return false;
              button.click();
              return true;
            }, id), true);
            await current.wait('group-chat-room', 'Preserve this owned message once across reconnect');
            assert.equal(report.posts, postsBeforeRestart);
            report.checks.reopenedInStudio = true;
            await inspectInterruptedMember(current, poll, interrupted, report);
            assert.equal(report.posts, postsBeforeRestart);
          }
        },
      });
      assert.ok(result.sameRoom && result.preservedCancelledMemberProcess &&
        result.originalAcceptedCallStayedUnique && result.retryLinkedToOriginal);
      assert.equal(report.desktop.length, 2);
      assert.ok(report.desktop.every(row => row.exitCode === 0 && !row.forcedStop));
      assert.equal(script.failures.length, 0);
      assert.equal(report.unexpectedRequests, 0);
      assert.equal(script.requests.filter(item => item.phase === 'draft-proposal').length, 3);
      report.checks.noResends = true;
      report.checks.quitWhileRunning = leaveRunning;
      report.checks.coldGroupRecovery = true;
      report.group = result;
    },
  };
}
