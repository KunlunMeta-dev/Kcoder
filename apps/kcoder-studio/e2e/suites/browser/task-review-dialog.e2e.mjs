import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { mkdir, readFile } from 'node:fs/promises';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { fillComposerText, readComposerText } from '../../harness/composer-input.mjs';
import { startTaskStudioClient } from '../../harness/task-studio-client.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { repoRoot, requireExecutable, runE2E, waitFor } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

await assertRendererBuildFresh();
const sourceDesktop = process.env.KCODER_E2E_VARIANT_ID === 'review-desktop';
await runE2E(
  import.meta.url,
  {
    testId: 'task-review-dialog',
    tier: 'full-integration',
    modelPolicy:
      'Synthetic review of a login checklist with a controlled loopback SSE provider, actual tool calls, real Gateway, app-server and Chromium; no live model or external account.',
    retainSuccessEvidence: true,
  },
  async (context) => {
    const binary = await requireExecutable(
      process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder'),
      'current KCoder binary'
    );
    const { path: workspace } = await materializeWorkspace(context, 'git-history', {
      instanceId: 'review-dialog',
    });
    const prompts = [
      '登录失败时，怎样避免重复提交？',
      '请整理登录流程的验收清单，保存为 login-checklist.md，再运行一次本地检查。',
    ];
    const replies = [
      '建议在请求进行时禁用提交按钮，收到响应后再恢复。失败后保留账号输入，方便用户重试。',
      '验收清单已保存。检查发现重试场景还缺少超时上限，请补充后再验收。',
    ];
    const file = 'login-checklist.md';
    const content =
      '# 登录验收清单\n\n- 核对连续点击只提交一次。\n- 核对网络中断后的重试提示。\n- 核对登录成功后的跳转。\n';
    let releaseFirst = false;
    const model = await startApprovalModelFixture(context, {
      responseSteps: ({ body }) => {
        const messages = body.messages ?? [];
        const idx = messages.findLastIndex(
          (m) => m.role === 'user' && prompts.some((p) => JSON.stringify(m.content).includes(p))
        );
        const input = JSON.stringify(messages[idx]?.content ?? '');
        const text = (content) => [{ delta: { role: 'assistant', content } }, { finishReason: 'stop' }];
        const tool = (id, name, args) => [
          {
            delta: {
              role: 'assistant',
              tool_calls: [
                { index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
              ],
            },
            finishReason: 'tool_calls',
          },
        ];
        if (input.includes(prompts[0]))
          return [
            { ready: () => releaseFirst, delta: { role: 'assistant', content: replies[0] } },
            { finishReason: 'stop' },
          ];
        if (input.includes(prompts[1])) {
          const count = messages.slice(idx + 1).filter((m) => m.role === 'tool').length;
          if (count === 0) return tool('owned_write', 'write', { file_path: file, content });
          if (count === 1)
            return tool('owned_check', 'bash', {
              command: "grep -q '超时上限' login-checklist.md || { printf '缺少超时上限\\n'; exit 1; }",
              timeout: 10000,
            });
          return text(replies[1]);
        }
        return text('登录流程验收');
      },
    });
    assert.equal(new URL(model.baseUrl).hostname, '127.0.0.1');
    const profile = context.pathInState('profile');
    await mkdir(profile, { mode: 0o700, recursive: true });
    await context.writeStateJson('profile/settings.json', {
      active_provider: 'fixture',
      model: 'fixture',
      permission_mode: 'bypass',
      max_retries: 0,
      history_enabled: true,
      goal_max_auto_continuations: 0,
      session_memory: { enabled: false },
      providers: {
        fixture: {
          api_format: 'openai_chat_completions',
          authentication: { mode: 'none' },
          endpoint: model.baseUrl,
          default_model: 'fixture',
          context_window_tokens: 128000,
          max_output_tokens: 4096,
          output_headroom_tokens: 8192,
          no_proxy: true,
          discover_models: false,
        },
      },
    });
    await context.writeStateJson('profile/trusted-folders.json', { trusted: [workspace] });
    const serversFile = await context.writeStateJson('servers.json', [
      { id: 'local', label: '本机演示工作区', transport: 'local', command: binary, workspace },
    ]);
    const session = await startTaskStudioClient(context, {
      label: 'review-desktop',
      binary,
      workspace,
      serversFile,
      profile,
      sourceDesktop,
      viewport: { width: 1440, height: 960 },
      hostEnv: {
        GIT_CEILING_DIRECTORIES: context.stateDir,
        GIT_CONFIG_NOSYSTEM: '1',
        RUST_LOG: 'warn',
      },
    });
    const { page, origin } = session;
    let step = 'login';
    const turns = [],
      errors = [],
      network = [],
      starts = [];
    const popovers = {},
      measurements = {},
      interactions = {};
    const state = () => ({
      host: session.host,
      step,
      starts: starts.length,
      turns: turns.length,
      modelCalls: model.requests.length,
      errors,
      network,
      popovers,
      measurements,
      interactions,
    });
    page.on('pageerror', (error) =>
      errors.push(context.redactText(error.stack?.slice(0, 1300) || error.name))
    );
    await page.route('**/*', (route) => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      network.push('other-origin');
      return route.abort();
    });
    page.on('websocket', (socket) => {
      socket.on('framesent', (event) => {
        try {
          const frame = JSON.parse(String(event.payload));
          if (frame.method === 'turn/start') starts.push(frame.params.threadId);
        } catch {}
      });
      socket.on('framereceived', (event) => {
        try {
          const frame = JSON.parse(String(event.payload));
          if (frame.method === 'turn/completed') turns.push(frame.params.turn);
        } catch {}
      });
    });
    const dialog = page.getByTestId('environment-task-review-dialog');
    const toolbar = page.getByTestId('task-review-toolbar-button');
    const result = dialog.getByTestId('environment-task-review-result');
    const selector = dialog.getByTestId('environment-task-review-turn-select');
    const toolMarks = new Map();
    const checkToolMark = async (name, button, panel) => {
      const geometry = (node) =>
        node
          .locator('svg')
          .first()
          .evaluate((svg) => [...svg.children].map((shape) => shape.outerHTML).join('|'));
      const mark = await geometry(button);
      assert.ok(mark.length > 0);
      assert.equal(await geometry(panel), mark, name + ' uses the same mark in its toolbar and title');
      toolMarks.set(name, mark);
      assert.equal(new Set(toolMarks.values()).size, toolMarks.size, 'one distinct mark per tool');
    };
    const close = async () => {
      await dialog.getByTestId('environment-task-review-dialog-close').click({ timeout: 4000 });
      await dialog.waitFor({ state: 'hidden', timeout: 4000 });
    };
    const open = async () => {
      await toolbar.click({ timeout: 12000 });
      await dialog.waitFor({ timeout: 6000 });
      await checkToolMark('review', toolbar, dialog);
    };
    const metrics = async (panel) =>
      panel.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return {
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          viewport: innerWidth,
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          screenHeight: innerHeight,
          excess: el.scrollWidth - el.clientWidth,
        };
      });
    const settle = async () =>
      page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      });
    const theme = async (colorScheme) => {
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await page.waitForFunction((value) => document.documentElement.dataset.theme === value, colorScheme, {
        timeout: 6000,
      });
      await settle();
    };
    const checkBox = (box) => {
      assert.ok(
        box.left >= -1 && box.right <= box.viewport + 1 && box.top >= -1 && box.bottom <= box.screenHeight + 1
      );
      assert.ok(box.excess <= 1, 'no horizontal overflow');
    };
    const shot = async (name) => {
      await page.mouse.move(2, 2);
      await settle();
      measurements[name] = await metrics(dialog);
      checkBox(measurements[name]);
      await page.screenshot({ path: context.pathInArtifacts(name + '.png'), animations: 'disabled' });
      await dialog.screenshot({ path: context.pathInArtifacts(name + '-panel.png'), animations: 'disabled' });
    };
    const accessories = async () => {
      const buttons = [
        ['task-feedback', page.getByTestId('task-feedback-button'), 'task-feedback-dialog-overlay'],
        ['session-messages', page.getByTestId('session-messages-open'), 'session-messages-dialog'],
        [
          'task-channel-binding',
          page.getByRole('button', { name: /绑定通道|Bind channel/ }),
          'task-channel-binding-dialog',
        ],
        ['environment-info', page.getByTestId('environment-info-button'), 'environment-info-popover'],
      ];
      for (const [name, control, testId] of buttons) {
        step = name;
        const button = control.filter({ visible: true }).first();
        if (!(await button.isVisible()) || !(await button.isEnabled())) {
          popovers[name] = { available: false, reason: (await button.isVisible()) ? 'disabled' : 'missing' };
          continue;
        }
        await button.click({ timeout: 6000 });
        const panel = page.getByTestId(testId);
        await panel.waitFor({ state: 'visible', timeout: 6000 });
        await page.mouse.move(2, 2);
        await settle();
        const surface = name === 'task-feedback' ? panel.getByRole('dialog') : panel;
        await checkToolMark(name, button, surface);
        await page.screenshot({ path: context.pathInArtifacts(name + '.png'), animations: 'disabled' });
        await surface.screenshot({
          path: context.pathInArtifacts(name + '-panel.png'),
          animations: 'disabled',
        });
        popovers[name] = { available: true, box: await metrics(surface) };
        checkBox(popovers[name].box);
        await theme('dark');
        await surface.screenshot({
          path: context.pathInArtifacts(name + '-dark-panel.png'),
          animations: 'disabled',
        });
        await theme('light');
        await page.setViewportSize({ width: 800, height: 720 });
        await settle();
        if (!(await panel.isVisible())) {
          await button.click({ timeout: 4000 });
          await panel.waitFor({ state: 'visible', timeout: 4000 });
        }
        popovers[name].narrow = await metrics(surface);
        checkBox(popovers[name].narrow);
        await surface.screenshot({
          path: context.pathInArtifacts(name + '-narrow-panel.png'),
          animations: 'disabled',
        });
        await page.setViewportSize({ width: 1440, height: 960 });
        await settle();
        if (!(await panel.isVisible())) {
          await button.click({ timeout: 4000 });
          await panel.waitFor({ state: 'visible', timeout: 4000 });
        }
        await page.keyboard.press('Escape');
        const closed = await panel.waitFor({ state: 'hidden', timeout: 1600 }).then(
          () => true,
          () => false
        );
        popovers[name].escape = closed;
        if (!closed)
          popovers[name].focus = await page.evaluate(() => ({
            active: document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.tagName,
            modal: [...document.querySelectorAll('[aria-modal="true"]')]
              .filter((el) => el.checkVisibility())
              .map((el) => el.getAttribute('data-testid')),
          }));
        assert.ok(closed, name + ' should close with Escape');
        await panel.waitFor({ state: 'hidden', timeout: 4000 });
        assert.equal(starts.length, 2);
        assert.equal(model.requests.length, 4);
      }
    };
    const send = async (n) => {
      await page.getByTestId('chat-message-input').fill(prompts[n], { timeout: 15000 });
      await page.getByTestId('send-message-button').click({ timeout: 6000 });
      await waitFor(() => starts.length === n + 1, 10000, 'native turn start', 50, context.abortSignal);
    };
    const terminal = async (n) => {
      await waitFor(() => turns.length === n + 1, 25000, 'owned turn completion', 75, context.abortSignal);
      assert.equal(turns[n].status, 'completed');
      await page.waitForFunction((text) => document.body.innerText.includes(text), replies[n], {
        timeout: 6000,
      });
    };
    try {
      await session.open();
      step = 'pick owned project';
      await page.getByTestId('project-work-button').first().click({ timeout: 15000 });
      const projects = page.getByTestId('project-work-menu');
      const choices = projects
        .getByTestId('project-options-list')
        .locator('button[data-testid^="project-option-"]');
      await choices.first().waitFor({ timeout: 12000 });
      assert.equal(await choices.count(), 1);
      await choices.first().click();
      await projects.waitFor({ state: 'hidden' });
      await page.getByTestId('execution-mode-button').click({ timeout: 5000 });
      await page.getByTestId('execution-mode-current-workspace-button').click({ timeout: 5000 });
      step = 'empty';
      await send(0);
      await waitFor(
        () => model.requests.length === 1,
        10000,
        'first response held by loopback fixture',
        50,
        context.abortSignal
      );
      await page.waitForFunction((text) => document.body.innerText.includes(text), prompts[0], {
        timeout: 6000,
      });
      await settle();
      await open();
      await dialog
        .getByText(/暂无已结束的回复|No completed|No finished/)
        .filter({ visible: true })
        .first()
        .waitFor({ state: 'visible', timeout: 4000 });
      await shot('empty');
      await theme('dark');
      await shot('empty-dark');
      await theme('light');
      assert.equal(await result.count(), 0);
      await close();
      releaseFirst = true;
      step = 'plain';
      await terminal(0);
      await open();
      await result.waitFor({ timeout: 8000 });
      await shot('plain');
      assert.ok((await result.getByTestId('review-answer-text').innerText()).includes(replies[0]));
      assert.equal(await result.getAttribute('data-turn-id'), turns[0].id);
      await close();
      step = 'files';
      await send(1);
      await terminal(1);
      await open();
      await result.waitFor({ timeout: 8000 });
      assert.equal(await readFile(resolve(workspace, file), 'utf8'), content);
      assert.equal(await result.getAttribute('data-turn-id'), turns[1].id);
      {
        const related = result.getByTestId('task-review-open-file').filter({ hasText: file }).first();
        const path = await related.getAttribute('aria-label', { timeout: 5000 });
        assert.ok(path && resolve(workspace, path) === resolve(workspace, file));
        assert.equal(await dialog.getByTestId('task-review-feedback').count(), 1);
        assert.ok((await result.getByTestId('review-answer-text').innerText()).includes(replies[1]));
      }
      assert.equal(await result.getByTestId('native-review-entry').count(), 2);
      await shot('files');
      await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark', null, {
        timeout: 5000,
      });
      await shot('files-dark');
      await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'light', null, {
        timeout: 5000,
      });
      step = 'narrow';
      await page.setViewportSize({ width: 800, height: 720 });
      await shot('narrow');
      {
        await page.setViewportSize({ width: 820, height: 860 });
        const originalStyle = await dialog.evaluate((el) => {
          const style = el.getAttribute('style');
          Object.assign(el.style, { width: '358px', maxWidth: '358px', minWidth: '0' });
          return style;
        });
        try {
          await shot('width-358-probe');
          assert.equal(measurements['width-358-probe'].width, 358);
        } finally {
          await dialog.evaluate(
            (el, style) => (style === null ? el.removeAttribute('style') : el.setAttribute('style', style)),
            originalStyle
          );
        }
      }
      await page.setViewportSize({ width: 1440, height: 960 });
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden', timeout: 4000 });
      popovers.review = { available: true, escape: true };
      await accessories();
      step = 'pick';
      const draft = '请保留这句未发送的备注。';
      await fillComposerText(page, draft);
      await open();
      const options = await selector.locator('option').evaluateAll((elements) =>
        elements.map((o) => ({
          id: o.getAttribute('data-turn-id'),
          message: o.getAttribute('data-message-id'),
        }))
      );
      for (const turn of turns) assert.ok(options.some((o) => o.id === turn.id && o.message));
      const choose = async (n) => {
        await selector.click({ timeout: 5000 });
        const list = page.locator('[data-settings-select-popup][role=listbox]');
        await list.waitFor({ state: 'visible', timeout: 5000 });
        if (!n)
          await page.screenshot({
            path: context.pathInArtifacts('history-picker.png'),
            animations: 'disabled',
          });
        const index = options.findLastIndex((o) => o.id === turns[n].id);
        assert.ok(index >= 0);
        await list.getByRole('option').nth(index).click({ timeout: 5000 });
        await waitFor(
          async () => (await result.getAttribute('data-turn-id')) === turns[n].id,
          6000,
          'selected native turn',
          50,
          context.abortSignal
        );
        const message = await result.getAttribute('data-message-id');
        assert.ok(options.some((o) => o.id === turns[n].id && o.message === message));
        assert.ok((await result.innerText()).includes(prompts[n]));
      };
      await choose(0);
      assert.equal(await result.getByTestId('native-review-entry').count(), 0);
      await shot('first-turn');
      await choose(1);
      interactions.picker = true;
      {
        step = 'jump to issue';
        const reader = dialog.getByTestId('environment-task-review-scroll');
        const evidence = result.getByTestId('task-review-evidence');
        assert.equal(await evidence.getAttribute('open'), null);
        await result.getByTestId('task-review-jump-issue').click({ timeout: 5000 });
        await settle();
        assert.ok(
          await evidence.evaluate((el) => el.open && el.querySelector('summary') === document.activeElement)
        );
        const issue = evidence.getByRole('button', { name: /失败|failed|grep/i }).first();
        await issue.waitFor({ state: 'visible', timeout: 5000 });
        assert.ok(await reader.evaluate((el) => el.scrollTop > 0));
        interactions.jumpFocused = true;
        await shot('jump-issue');
        await dialog.getByTestId('review-previous-response').click({ timeout: 5000 });
        await waitFor(
          async () => (await result.getAttribute('data-turn-id')) === turns[0].id,
          6000,
          'previous reply',
          50,
          context.abortSignal
        );
        assert.equal(await reader.evaluate((el) => el.scrollTop), 0);
        interactions.scrollReset = true;
        assert.ok(await dialog.getByTestId('review-previous-response').isDisabled());
        await dialog.getByTestId('review-next-response').click({ timeout: 5000 });
        await waitFor(
          async () => (await result.getAttribute('data-turn-id')) === turns[1].id,
          6000,
          'next reply',
          50,
          context.abortSignal
        );
        assert.ok(await dialog.getByTestId('review-next-response').isDisabled());
        interactions.arrows = true;
      }
      step = 'command detail';
      const command = result
        .getByTestId('native-review-entry')
        .filter({ hasText: /grep|bash/ })
        .last();
      await command.waitFor({ timeout: 5000 });
      assert.match(await command.innerText(), /退出码 1|exit code 1/i);
      await command.getByTestId('native-review-details').click({ timeout: 5000 });
      await command.getByTestId('native-review-output').waitFor({ timeout: 5000 });
      assert.ok((await command.getByTestId('native-review-output').innerText()).includes('缺少超时上限'));
      await command.scrollIntoViewIfNeeded();
      await shot('command');
      step = 'feedback draft';
      await command.getByTestId('native-review-feedback').click({ timeout: 5000 });
      await dialog.waitFor({ state: 'hidden', timeout: 6000 });
      await waitFor(
        async () => {
          const text = await readComposerText(page);
          return text.includes(draft) && text.includes(turns[1].id);
        },
        8000,
        'original draft and selected evidence',
        100,
        context.abortSignal
      );
      interactions.draftPreserved = true;
      {
        step = 'mobile 390';
        await open();
        await result.waitFor({ timeout: 6000 });
        await page.setViewportSize({ width: 390, height: 844 });
        await settle();
        interactions.mobile390 = {
          dialogVisible: await dialog.isVisible(),
          toolbarVisible: await toolbar.isVisible(),
        };
        if (await dialog.isVisible()) {
          await shot('mobile-390');
          await page.keyboard.press('Escape');
          await dialog.waitFor({ state: 'hidden', timeout: 4000 });
        } else {
          await page.screenshot({
            path: context.pathInArtifacts('mobile-shell.png'),
            animations: 'disabled',
          });
        }
        await page.setViewportSize({ width: 1440, height: 960 });
        await settle();
        if (await dialog.isVisible()) await close();
      }
      step = 'open owned file';
      await open();
      const openArtifact = result.getByTestId('native-review-open-artifact').filter({ hasText: file });
      await openArtifact.first().click({ timeout: 6000 });
      if (await dialog.isVisible()) await close();
      const filePath = page.getByTestId('workspace-file-path').filter({ hasText: file });
      await filePath.waitFor({ timeout: 12000 });
      assert.equal(resolve((await filePath.innerText()).trim()), resolve(workspace, file));
      await page
        .locator('[data-testid="workspace-file-source-version"][data-version-state="matches"]')
        .waitFor({ state: 'visible', timeout: 10000 });
      interactions.artifactVersionMatches = true;
      await settle();
      await page.screenshot({ path: context.pathInArtifacts('opened-file.png'), animations: 'disabled' });
      interactions.openArtifact = true;
      assert.equal(starts.length, 2);
      assert.equal(new Set(starts).size, 1);
      assert.equal(model.requests.length, 4);
      for (const [name, details] of Object.entries(popovers)) {
        assert.ok(details.available && details.escape, name + ' unavailable: ' + details.reason);
      }
      assert.deepEqual(errors, []);
      assert.deepEqual(network, []);
      await context.writeArtifactJson('dialog.json', state());
    } catch (error) {
      await context.writeArtifactJson('dialog-failed.json', state());
      if (step !== 'login' && !page.isClosed()) {
        try {
          await page.screenshot({ path: context.pathInArtifacts('failed.png'), timeout: 5000 });
        } catch {
          await context.writeArtifactJson('screenshot-unavailable.json', { step, closed: page.isClosed() });
        }
      }
      throw error;
    } finally {
      releaseFirst = true;
      await session.close();
    }
  }
);
