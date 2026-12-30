import { runPeerWakeBudgetScenario } from './peer-wake-budget-scenario.mjs';
import { runPeerColdTargetScenario } from './peer-cold-target-scenario.mjs';
import { runPeerLifecycleScenario } from './peer-lifecycle-scenario.mjs';
import { runToolArgumentRecoveryScenario } from './tool-argument-recovery-scenario.mjs';
import { runPeerGatewayRecoveryScenario } from './peer-gateway-recovery-scenario.mjs';
import { runPeerSessionsScenario } from './peer-sessions-scenario.mjs';
import { runPeerCrossTargetScenario } from './peer-cross-target-scenario.mjs';
import { runPeerStudioScenario } from './peer-studio-scenario.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { attachBrowserConsole, captureStep, formatBrowserConsole } from './browser-evidence.mjs';
import { createRunContext, verifyRunContextIntegrity } from './run-context.mjs';
import { browserLaunchOptions, shellQuote } from './runner-options.mjs';
import { submitTerminalLine } from './terminal-interaction.mjs';
import { runBrowserScenarioLifecycle, settleLifecycleStep } from './browser-lifecycle.mjs';

// The model protocol is a loopback fixture; the shell tools, TUI, PTY and
// xterm renderer are the real implementation under test.
export async function runToolLivenessScenario(options, runtime) {
  if (options.scenario === 'peer-sessions-gateway-cross-target') return runPeerCrossTargetScenario(options, runtime);
  if (options.scenario === 'peer-studio-gateway-cross-target') return runPeerStudioScenario(options, runtime);
  if (['peer-cold-target', 'peer-cold-target-long-history'].includes(options.scenario)) return runPeerColdTargetScenario(options, runtime);
  if (['peer-lifecycle', 'peer-lifecycle-gateway'].includes(options.scenario)) return runPeerLifecycleScenario(options, runtime);
  if (options.scenario === 'peer-wake-budget') return runPeerWakeBudgetScenario(options, runtime);
  if (['peer-studio-browser', 'peer-studio-readonly-failure'].includes(options.scenario)) return runPeerStudioScenario(options, runtime);
  if (['peer-gateway-source-close', 'peer-gateway-revoke', 'peer-gateway-ttl', 'peer-local-ttl', 'peer-local-source-close', 'peer-gateway-owner-expiry'].includes(options.scenario)) return runPeerGatewayRecoveryScenario(options, runtime);
  if (['peer-sessions', 'peer-sessions-gateway', 'peer-sessions-gateway-renewal', 'peer-sessions-gateway-expected-turn'].includes(options.scenario)) return runPeerSessionsScenario(options, runtime);
  if (options.scenario.startsWith('tool-arguments-')) return runToolArgumentRecoveryScenario(options, runtime);
  if (process.platform !== 'linux') throw new Error('tool-liveness currently requires a Linux shell');
  const artifacts = await createRunContext(options, 'tool-liveness', runtime.runContextRuntime());
  const requests = [];
  const samples = [];
  const browserConsole = [];
  const trace = [];
  const mixedFamilies = options.scenario === 'mixed-families';
  const mixedSleep = options.scenario === 'sleep-tool' || mixedFamilies;
  const longWait = options.scenario === 'long-wait';
  const thinkingBetweenTools = options.scenario === 'thinking-between-tools';
  const noticeFirst = options.scenario === 'folded-tool-notice';
  const repeatedThinking = options.scenario === 'folded-tool-reasoning' || noticeFirst;
  const foldedHeight = options.scenario === 'folded-tool-height' || repeatedThinking;
  const goalStall = options.scenario === 'goal-stall';
  let thinkingStarted = false, finishThinking;
  const thinkingGate = new Promise(resolve => { finishThinking = resolve; });
  let session, browser, page;
  let executable;
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') { response.writeHead(404).end(); return; }
    try {
      let raw = '';
      for await (const chunk of request) {
        raw += chunk;
        assert.ok(Buffer.byteLength(raw) <= 2 * 1024 * 1024);
      }
      const body = JSON.parse(raw);
      requests.push(body);
      let delta, finish;
      if (goalStall) {
        const users = body.messages.filter(m => m.role === 'user').map(m => JSON.stringify(m.content)).join(' ');
        const occurrences = users.match(/<goal_continuation>/g)?.length ?? 0;
        samples.push({ turn: requests.length, occurrences, resume: users.includes('Reason: resume') });
        assert.equal(occurrences, 1);
        assert.ok(requests.length <= 4);
        delta = { role: 'assistant', content: 'Still planning. No evidence yet.' };
        finish = 'stop';
      } else if (foldedHeight) {
        const step = requests.length;
        if (step > 1) {
          assert.ok(body.messages.some(m => m.role === 'tool' && m.tool_call_id === `height-${step - 1}`));
          // Keep the completed state visible between successive shell calls.
          await new Promise(resolve => setTimeout(resolve, 350));
        }
        if (step <= 10) {
          const padding = step % 4 < 2 ? '' : '长命令预览 '.repeat(20);
          const command = noticeFirst && step === 1 ? "sleep 0.35; printf 'error summary retained'"
            : repeatedThinking && step % 2 === 0
            ? `sleep 0.35; cat <<'END_SAMPLE'\nSAMPLE_${step} ${padding}\nsecond line\nEND_SAMPLE`
            : `sleep 0.45; printf 'SAMPLE_${step}' # ${padding}`;
          delta = { role: 'assistant', tool_calls: [{ index: 0, id: `height-${step}`, type: 'function',
            function: { name: 'Bash', arguments: JSON.stringify({ command }) } }] };
          if (step === 5) {
            delta.tool_calls.push(
              { index: 1, id: 'height-read', type: 'function',
                function: { name: 'Read', arguments: JSON.stringify({ file_path: 'src/sample.txt' }) } },
              { index: 2, id: 'height-grep', type: 'function',
                function: { name: 'Grep', arguments: JSON.stringify({ pattern: 'sample', path: 'src' }) } },
            );
          }
          if (step === 1) delta.content = Array.from({ length: options.rows + 4 }, (_, i) => `row ${i}\n`).join('') + 'ABOVE_TOOLS';
          finish = 'tool_calls';
        } else {
          delta = { role: 'assistant', content: 'TUI_LIVENESS_FINISHED' };
          finish = 'stop';
        }
      } else if (requests.length === 1) {
        assert.ok(body.tools.some(tool => tool.function?.name === 'Bash'));
        if (mixedSleep) assert.ok(body.tools.some(tool => tool.function?.name === 'Sleep'));
        if (mixedFamilies) {
          for (const name of ['Read', 'Grep']) assert.ok(body.tools.some(tool => tool.function?.name === name));
        }
        const tools = mixedFamilies ? [
          { name: 'Read', input: { file_path: 'src/sample.txt', offset: 1, limit: 20 } },
          { name: 'Grep', input: { pattern: 'sample', path: 'src', output_mode: 'content', head_limit: 20 } },
          { name: 'Bash', input: { command: "printf 'started' > .tui-liveness-started; printf 'LIVENESS_FAST_DONE\\n'", timeout: 20000 } },
          { name: 'Sleep', input: { duration_seconds: 20 } },
        ] : mixedSleep ? [
          { name: 'Bash', input: { command: "printf 'started' > .tui-liveness-started; printf 'LIVENESS_FAST_DONE\\n'", timeout: 20000 } },
          { name: 'Sleep', input: { duration_seconds: 20 } },
        ] : [
          { name: 'Bash', input: { command: "printf 'LIVENESS_FAST_DONE\\n'", timeout: 20000 } },
          { name: 'Bash', input: { command: `printf 'started' > .tui-liveness-started; sleep ${thinkingBetweenTools ? 4 : longWait ? 30 : 20}; printf 'LIVENESS_SLOW_DONE\\n'`, timeout: 40000 } },
        ];
        delta = { role: 'assistant', tool_calls: tools.map((tool, index) => ({
          index, id: `liveness-${index}`, type: 'function',
          function: { name: tool.name, arguments: JSON.stringify(tool.input) },
        })) };
        finish = 'tool_calls';
      } else {
        const ids = body.messages.filter(message => message.role === 'tool').map(message => message.tool_call_id);
        for (let index = 0; index < (mixedFamilies ? 4 : 2); index++) {
          assert.ok(ids.includes(`liveness-${index}`), 'Every original tool result must reach the model');
        }
        delta = { role: 'assistant', content: 'TUI_LIVENESS_FINISHED' };
        finish = 'stop';
      }
      const frame = (value, stop) => ({ id: 'liveness-fixture', object: 'chat.completion.chunk', model: body.model,
        choices: [{ index: 0, delta: value, finish_reason: stop }] });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (foldedHeight && (repeatedThinking ? requests.length > 1 && finish === 'tool_calls' : [2, 4, 7, 10].includes(requests.length))) {
        // Exercise each intermediate layout before the next call is executable.
        const stream = async partial => {
          response.write(`data: ${JSON.stringify(frame(partial, null))}\n\n`);
          await new Promise(resolve => setTimeout(resolve, repeatedThinking ? 140 : 300));
        };
        await stream({ role: 'assistant', reasoning_content: 'FOLDED_REASONING\nA second line.' });
        if (repeatedThinking) {
          await stream({ reasoning_content: ' 多步检查'.repeat(40) });
          await stream({ reasoning_content: '\n\nFOLDED_REASONING\n尾部。' });
        }
        if (requests.length >= 7) await stream({ content: '\n\n' });
        const [call, ...otherCalls] = delta.tool_calls;
        const { name, arguments: args } = call.function;
        const split = Math.floor(args.length / 2);
        await stream({ tool_calls: [{ ...call, function: { name, arguments: args.slice(0, split) } }] });
        delta = { tool_calls: [{ index: 0, function: { arguments: args.slice(split) } }, ...otherCalls] };
      }
      if (thinkingBetweenTools && requests.length > 1) {
        response.write(`data: ${JSON.stringify(frame({ role: 'assistant', reasoning_content: 'THINKING_STABILITY_SENTINEL\nA second reasoning line must stay inside the folded group.' }, null))}\n\n`);
        thinkingStarted = true;
        await thinkingGate;
      }
      response.end(`data: ${JSON.stringify(frame(delta, null))}\n\ndata: ${JSON.stringify(frame({}, finish))}\n\ndata: [DONE]\n\n`);
    } catch (error) {
      response.writeHead(400).end();
      samples.push({ fixtureError: String(error) });
    }
  });
  const json = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + '\n');
  const runOptions = { ...options, repoRoot: runtime.repoRoot,
    commandOverride: options.commandOverride || (options.nativeExecutable
      ? `exec ${shellQuote(options.nativeExecutable.path)} --cwd {workspace}`
      : '{repoRoot}/target/debug/kcoder --cwd {workspace}'),
    runDir: artifacts.dir, workspaceDir: artifacts.workspace, configHome: artifacts.configHome, requestsDir: artifacts.requestsDir };

  const collectFrames = async (phase) => {
    const seen = new Set();
    for (let index = 0; index < 16; index++) {
      const visible = await page.evaluate(() => window.tuiLab.visibleText());
      const title = mixedFamilies ? /[◇◈◆]\s*tools\s+read x1.*grep x1.*bash x1.*Sleep x1/
        : mixedSleep ? /[◇◈◆]\s*tools\s+bash x1.*Sleep x1/ : /[◇◈◆]\s*tools\s+bash x2/;
      const line = visible.split('\n').find(row => title.test(row));
      assert.ok(line, `The two-tool summary must remain visible during ${phase}`);
      assert.ok(visible.includes(mixedSleep ? 'Sleep running' : 'bash running'), 'The slow tool must still be running');
      const indicator = line.match(/[◇◈◆]/)?.[0];
      seen.add(indicator);
      samples.push({ phase, atMs: Date.now(), indicator, line });
      await page.waitForTimeout(150);
    }
    assert.ok(seen.size >= 2, `The running tool summary stopped animating during ${phase}: ${[...seen]}`);
    return [...seen];
  };

  const collectExpandedFooterFrames = async () => {
    const seen = new Set();
    for (let index = 0; index < 16; index++) {
      const visible = await page.evaluate(() => window.tuiLab.visibleText());
      const footer = visible.split('\n').findLast(row => row.includes('Running') && /[▁▃▆█]{4}/.test(row));
      assert.ok(footer, 'The expanded tool view must retain a running activity indicator');
      const indicator = footer.match(/[▁▃▆█]{4}/)?.[0];
      seen.add(indicator);
      samples.push({ phase: 'expanded-footer', atMs: Date.now(), indicator, line: footer });
      await page.waitForTimeout(150);
    }
    assert.ok(seen.size >= 2, `The expanded tool activity stopped animating: ${[...seen]}`);
    return [...seen];
  };

  return runBrowserScenarioLifecycle({
    execute: async () => {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      await mkdir(artifacts.configDir, { recursive: true });
      await json(path.join(artifacts.configDir, 'settings.json'), {
        active_provider: 'fixture', credential_store: 'file', permission_mode: 'yolo', max_retries: 0,
        providers: { fixture: { api_format: 'openai_chat_completions',
          endpoint: `http://127.0.0.1:${server.address().port}/v1`, authentication: { mode: 'none' },
          default_model: 'fixture', context_window_tokens: 128000, max_output_tokens: 2048,
          output_headroom_tokens: 2048, capabilities: { text: true, tools: true, reasoning: thinkingBetweenTools || foldedHeight },
          no_proxy: true, discover_models: false } },
      });
      await runtime.writeStartMeta(artifacts, runOptions, runOptions.commandOverride, 'tool-liveness');
      session = await runtime.startSession(runOptions);
      browser = await chromium.launch(browserLaunchOptions(options));
      page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
      attachBrowserConsole(page, browserConsole);
      await page.goto(session.url);
      await page.waitForFunction(() => window.tuiLab?.ready, null, { timeout: options.timeoutMs });
      assert.equal(await page.evaluate(() => window.tuiLab.renderer), 'webgl');
      const wait = text => page.waitForFunction(text => window.tuiLab.visibleText().includes(text), text, { timeout: options.timeoutMs });
      await wait('Ask KCoder');
      const procExe = `/proc/${session.ptyProcess.pid}/exe`;
      const exePath = await readlink(procExe);
      const digest = createHash('sha256');
      await new Promise((resolve, reject) => createReadStream(procExe)
        .on('data', chunk => digest.update(chunk)).on('end', resolve).on('error', reject));
      executable = { pid: session.ptyProcess.pid, path: exePath, sha256: digest.digest('hex') };
      if (options.nativeExecutable) assert.equal(executable.sha256, options.nativeExecutable.sha256);
      if (goalStall) {
        await submitTerminalLine(page, '/goal Verify the controlled fixture');
        await wait('Goal paused');
        await page.waitForTimeout(900);
        assert.equal(requests.length, 3, 'a stalled goal must stay paused');
        await submitTerminalLine(page, '/goal status');
        await wait('3 consecutive automatic turns without progress');
        await wait('3 this process, no fixed limit');
        const transcript = await page.evaluate(() => window.tuiLab.visibleText());
        assert.equal(transcript.split('\n').filter(line => line.includes('Still planning.')).length, 3);
        assert.equal(transcript.split('Goal continuation').length - 1, 2);
        assert.ok(transcript.lastIndexOf('Still planning.') < transcript.indexOf('Goal paused after'));
        await captureStep(page, trace, 'goal-stalled', path.join(artifacts.dir, 'goal-stalled.png'));
        await submitTerminalLine(page, '/goal resume');
        await page.waitForFunction(() => window.tuiLab.visibleText().includes('Goal running'), null,
          { timeout: options.timeoutMs });
        const deadline = Date.now() + options.timeoutMs;
        while (requests.length < 4 && Date.now() < deadline) await page.waitForTimeout(25);
        assert.equal(requests.length, 4);
        assert.equal(samples.at(-1).resume, true);
        assert.ok(samples.every(sample => sample.occurrences === 1));
        return { realPty: true, renderer: 'webgl', loopbackModelOnly: true, pausedAfter: 3, explicitResume: true };
      }
      if (foldedHeight) {
        const probe = await page.evaluateHandle(observeFoldedTools);
        try {
          await submitTerminalLine(page, 'Run the controlled shell previews.');
          await page.waitForFunction(({ frames }) => frames.some(frame => frame.count === 3 && !frame.running)
            || window.tuiLab.visibleText().includes('TUI_LIVENESS_FINISHED'), probe, { timeout: options.timeoutMs });
          await captureStep(page, trace, 'long-previews', path.join(artifacts.dir, 'long-previews.png'));
          await wait('TUI_LIVENESS_FINISHED');
        } finally {
          samples.push(...await probe.evaluate(({ frames, listener }) => {
            listener.dispose();
            return frames;
          }));
          await probe.dispose();
        }
        assert.equal(requests.length, 11);
        for (const id of ['height-read', 'height-grep']) {
          assert.ok(requests.at(-1).messages.some(m => m.role === 'tool' && m.tool_call_id === id),
            `Missing mixed-batch result ${id}`);
        }
        if (noticeFirst) {
          const visible = samples.filter(frame => frame.notice && !frame.groups);
          assert.ok(visible.length > 1, 'Important tool output should stay visible');
          for (const frame of visible) {
            assert.equal(frame.reasoning, false, 'A reasoning preview opened after an important tool');
            assert.equal(frame.anchor, visible[0].anchor, 'Reasoning displaced the last important tool');
          }
        } else {
          assertFoldedToolPositions(samples);
        }
        return { realPty: true, renderer: 'webgl', realShell: true, loopbackModelOnly: true, foldedHeight: true, frames: samples.length };
      }
      await submitTerminalLine(page, 'Run the two controlled shell tools.');

      const started = path.join(artifacts.workspace, '.tui-liveness-started');
      const deadline = Date.now() + options.timeoutMs;
      while (!existsSync(started) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
      assert.ok(existsSync(started), 'The real slow shell must have started');
      const observedStart = Date.now();
      await page.waitForFunction(({ mixedSleep, mixedFamilies }) => {
        const text = window.tuiLab.visibleText();
        const title = mixedFamilies ? /[◇◈◆]\s*tools\s+read x1.*grep x1.*bash x1.*Sleep x1/
          : mixedSleep ? /[◇◈◆]\s*tools\s+bash x1.*Sleep x1/ : /[◇◈◆]\s*tools\s+bash x2/;
        return title.test(text)
          && (mixedSleep ? text.includes('Sleep running') : text.includes('bash running'));
      }, { mixedSleep, mixedFamilies }, { timeout: options.timeoutMs });

      const idleFrames = await collectFrames('without-input');
      await captureStep(page, trace, 'running-without-input', path.join(artifacts.dir, 'running-without-input.png'));
      if (thinkingBetweenTools) {
        const before = (await page.evaluate(() => window.tuiLab.visibleText())).split('\n');
        const toolRow = before.findIndex(line => line.includes('tools bash x2'));
        while (!thinkingStarted && Date.now() < deadline) await page.waitForTimeout(50);
        assert.ok(thinkingStarted, 'The real provider stream must enter reasoning after the tools');
        await page.waitForTimeout(250);
        for (let sample = 0; sample < 8; sample++) {
          const rows = (await page.evaluate(() => window.tuiLab.visibleText())).split('\n');
          assert.ok(!rows.some(line => line.includes('THINKING_STABILITY_SENTINEL')),
            'Live reasoning must not unfold the collapsed tool group');
          assert.equal(rows.findIndex(line => line.includes('tools bash x2')), toolRow,
            'The collapsed group must not move when reasoning begins');
          samples.push({ phase: 'folded-thinking', toolRow, sample });
          await page.waitForTimeout(120);
        }
        await captureStep(page, trace, 'folded-thinking', path.join(artifacts.dir, 'folded-thinking.png'));
        finishThinking();
        await wait('TUI_LIVENESS_FINISHED');
        assert.ok(!(await page.evaluate(() => window.tuiLab.visibleText())).includes('THINKING_STABILITY_SENTINEL'));
        await captureStep(page, trace, 'thinking-finished', path.join(artifacts.dir, 'thinking-finished.png'));
        return { realPty: true, renderer: 'webgl', realShell: true, loopbackModelOnly: true,
          foldedThinkingStable: true, ordinaryFinalReplyVisible: true, samples: 8 };
      }
      let lateFrames;
      if (longWait) {
        await page.waitForTimeout(Math.max(0, 16000 - (Date.now() - observedStart)));
        lateFrames = await collectFrames('after-silence-threshold');
        await captureStep(page, trace, 'long-wait-without-input', path.join(artifacts.dir, 'long-wait-without-input.png'));
      }
      await page.locator('#terminal').click();
      await page.keyboard.type('queued while running');
      await wait('queued while running');
      const typingFrames = await collectFrames('while-typing');
      await page.keyboard.press('Enter');
      await wait('Messages to be submitted');
      await captureStep(page, trace, 'queued-during-tool', path.join(artifacts.dir, 'queued-during-tool.png'));
      let expandedFrames;
      if (mixedFamilies) {
        await page.keyboard.press('Alt+t');
        expandedFrames = await collectExpandedFooterFrames();
        await captureStep(page, trace, 'expanded-during-tool', path.join(artifacts.dir, 'expanded-during-tool.png'));
      }
      await wait('TUI_LIVENESS_FINISHED');
      assert.ok(requests.length >= 2);
      await json(path.join(artifacts.dir, 'animation-samples.json'), samples);
      return { realPty: true, renderer: 'webgl', realShell: true, mixedSleep, mixedFamilies, longWait, loopbackModelOnly: true,
        animatedWithoutInput: idleFrames, animatedAfterSilenceThreshold: lateFrames,
        animatedWhileTyping: typingFrames, expandedFrames, queuedInputVisible: true };
    },
    captureBeforeCleanup: async () => {
      if (page) {
        await page.screenshot({ path: path.join(artifacts.dir, 'last-screen.png') }).catch(() => {});
        await writeFile(artifacts.text, await page.evaluate(() => window.tuiLab?.visibleText() || '').catch(() => '')).catch(() => {});
      }
      if (session) await writeFile(artifacts.ptyLog, session.getPtyLog());
      await writeFile(artifacts.browserConsoleLog, formatBrowserConsole(browserConsole));
      await json(path.join(artifacts.dir, 'animation-samples.json'), samples);
    },
    cleanup: async () => {
      finishThinking();
      const steps = [];
      if (browser) steps.push(await settleLifecycleStep('browser', () => browser.close()));
      if (session) steps.push(await settleLifecycleStep('session', () => session.stop()));
      steps.push(await settleLifecycleStep('fixture', () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })));
      const exit = session ? await settleLifecycleStep('pty-exit', () => session.exitPromise) : { status: 'completed' };
      return { steps, ptyExitObserved: exit.status === 'completed' };
    },
    onFailure: async error => { await json(path.join(artifacts.dir, 'failure.json'), { error: String(error), executable, requests: requests.length, samples }); console.error(artifacts.dir); },
    onSuccess: async (result, cleanup) => {
      await verifyRunContextIntegrity(artifacts, runtime.runContextRuntime());
      await json(artifacts.assertions, { ok: true, ...result });
      await json(artifacts.meta, { mode: 'tool-liveness', command: runOptions.commandOverride, executable, result, trace, cleanup });
      console.log(artifacts.dir);
    },
  });
}

// Run in the browser so the screenshot and Playwright round trips cannot hide a short-lived shift.
function observeFoldedTools() {
  const frames = [];
  const listener = window.tuiLab.onCompletedRender(text => {
    if (text.includes('TUI_LIVENESS_FINISHED')) {
      listener.dispose();
      return;
    }
    const rows = text.split('\n');
    const toolRow = rows.findIndex(row => row.includes('tools bash x'));
    if (toolRow < 0 && !frames.length) return;
    frames.push({
      atMs: performance.now(),
      count: Number(rows[toolRow]?.match(/bash x(\d+)/)?.[1] ?? 0),
      running: text.includes('bash running'),
      reasoning: text.includes('FOLDED_REASONING'),
      notice: text.includes('error summary retained'),
      groups: rows.filter(row => row.includes('to expand tools')).length,
      toolRow,
      hintRow: rows.findIndex(row => row.includes('to expand tools')),
      anchor: rows.findIndex(row => row.includes('ABOVE_TOOLS')),
      composer: rows.findIndex(row => row.includes('Ask KCoder')),
    });
  });
  return { frames, listener };
}

function assertFoldedToolPositions(frames) {
  assert.ok(frames.some(s => s.running) && frames.some(s => !s.running));
  let previous = frames[0];
  for (const frame of frames) {
    const context = `bash x${frame.count} at ${Math.round(frame.atMs)}ms`;
    assert.ok(frame.toolRow >= 0 && frame.anchor >= 0 && frame.composer >= 0, `Missing visible rows at ${context}`);
    assert.equal(frame.reasoning, false, `Reasoning escaped the folded group at ${context}`);
    assert.equal(frame.groups, 1, `A folded group split at ${context}`);
    assert.equal(frame.hintRow - frame.toolRow, 1 + Math.min(frame.count, 2), `Unexpected preview height at ${context}`);
    // Only the second preview can add a row. With a full transcript the composer stays put.
    const growth = previous.count === 1 && frame.count === 2 ? 1 : 0;
    assert.equal(frame.toolRow, previous.toolRow - growth, `Tool group moved at ${context}`);
    assert.equal(frame.anchor, previous.anchor - growth, `Preceding text moved at ${context}`);
    assert.equal(frame.composer, previous.composer, `Composer moved at ${context}`);
    previous = frame;
  }
  assert.deepEqual([...new Set(frames.map(frame => frame.count))], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
}
