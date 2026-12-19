import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { startOwnedDisplay } from '../../harness/ai-verify-gateway.mjs';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { createStorageNativeInput } from '../../harness/desktop-storage-operation.mjs';
import { runE2E, waitFor } from '../../harness/run-context.mjs';
import { startSourceDesktop, invokeDesktopMenu } from '../../harness/source-desktop.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';
import { hashHistoryFile } from '../../harness/migration-large-history.mjs';

const native = process.env.KCODER_E2E_KCODER_BIN;
const choice = process.env.KCODER_E2E_VARIANT_ID;
assert.ok(['observer-cancel', 'observer-close', 'owner-quit'].includes(choice));
assert.equal(process.platform, 'linux');
assert.notEqual(process.getuid(), 0);
assert.equal(process.env.KCODER_E2E_REQUIRE_CHROMIUM_SANDBOX, '1');
assert.equal(await hashHistoryFile(native), process.env.KCODER_E2E_KCODER_BIN_SHA256);

await runE2E(import.meta.url, {
  testId: 'linux-desktop-shared-turn-close', tier: 'manual-live', variantId: choice,
  modelPolicy: 'Real Electron and Native, loopback synthetic model with one delayed response.',
}, async context => {
  const display = await startOwnedDisplay(context);
  const { path:workspace } = await materializeWorkspace(context, 'minimal', {instanceId:'shared-turn'});
  const provider = await startApprovalModelFixture(context, { textOnly:true, delayedRequestNumber:2,
    streamDelayMs:18000, textOnlyResponse:({ requestNumber }) => 'OWNED_WINDOW_COMPLETE_' + requestNumber });
  await context.writeStateJson('profile/settings.json', {
    active_provider:'fixture', max_retries:0, auto_memory_enabled:false, session_memory:{ enabled:false },
    providers:{ fixture:{ api_format:'openai_chat_completions', authentication:{ mode:'none' },
      endpoint:provider.baseUrl, default_model:'fixture', context_window_tokens:128000,
      max_output_tokens:4096, output_headroom_tokens:4096, no_proxy:true, discover_models:false } },
  });
  const report = {};
  const step = async phase => context.writeProgressJson('progress.json', { phase, ...report });
  await step('launch');
  const launch = label => startSourceDesktop(context, {
    label, workspace, kcoderBin:native, ownedDisplay:display,
    desktopProfile:context.pathInState('shared-userdata'),
    profile:context.pathInState('profile'),
    env:{ KCODER_TARGET_DIR:resolve(native, '../..'), KCODER_STUDIO_DISABLE_LOCAL_MODELS:'1',
      KCODER_STUDIO_P2P:'0', KCODER_STUDIO_DATA_DIR:context.pathInState('gateway') },
  });
  const host = await launch('shared-desktop');
  const { page, child } = host;
  const active = async (target, message) => target.getByTestId('message-assistant')
    .filter({ hasText:message }).waitFor({ timeout:30000 });
  const send = async prompt => {
    await page.getByTestId('chat-message-input').fill(prompt);
    await page.getByTestId('send-message-button').click();
  };
  const input = createStorageNativeInput(context, { display, xdotool:'/usr/bin/xdotool', label:'shared-turn' });
  const windows = async () => {
    assert.equal(child.exitCode, null);
    assert.equal(display.child.exitCode, null);
    return (await input(['search','--onlyvisible','--pid',String(child.pid)])).split(/\s+/).filter(Boolean);
  };
  try {
    await page.getByTestId('desktop-sidebar').waitFor();
    await step('first-turn');
    await send('Original owned conversation');
    await active(page, 'OWNED_WINDOW_COMPLETE_1');
    const task = new URL(page.url()).searchParams.get('taskId');
    assert.match(task, /^kcoder:local:[a-zA-Z0-9_-]+$/);
    await step('open-observer');
    const next = page.context().waitForEvent('page');
    await invokeDesktopMenu(page, 'newWindow');
    const peer = await next;
    assert.ok(await page.evaluate(() => typeof window.kcoderDesktopHost.takeFileOpenRequests === 'function'));
    await peer.getByTestId('runtime-local-task-row-' + task).click();
    await active(peer, 'OWNED_WINDOW_COMPLETE_1');
    assert.ok(await peer.evaluate(() => !window.kcoderDesktopHost.takeFileOpenRequests));
    assert.equal(new URL(peer.url()).searchParams.get('taskId'), task);
    await page.bringToFront();
    await step('followup');
    await send('Second owned request');
    await Promise.all([page,peer].map(target => active(target, 'ACTIVE_STREAM_PARTIAL')));
    report.sharedStreaming = true;
    assert.equal(provider.requests.length, 2);
    const latestUser = request => JSON.stringify(request.messages.findLast(message => message.role === 'user')?.content);
    assert.ok(latestUser(provider.requests[1]).includes('Second owned request'));
    const closing = choice === 'owner-quit' ? page : peer;
    if (closing === page) await page.evaluate(() =>
      window.kcoderDesktopHost.setPreferences({ closeToTrayEnabled: false, language:'en' }));
    await closing.bringToFront();
    const existing = new Set(await windows());
    await step('close-prompt');
    await closing.evaluate(() => { void window.kcoderDesktopHost.windowAction('close'); });
    const prompt = await waitFor(async () => {
      const fresh = (await windows()).filter(id => !existing.has(id));
      if (fresh.length !== 1) return;
      return await input(['getwindowname',fresh[0]]) === 'KCoder Studio' ? fresh[0] : undefined;
    }, 6500, 'unique Studio confirmation', 150, context.abortSignal);
    assert.equal(await input(['getwindowpid', prompt]), String(child.pid));
    assert.equal(await page.getByText(/OWNED_WINDOW_COMPLETE_2/).count(), 0);
    await input(['windowfocus','--sync',prompt]);
    assert.equal(await input(['getwindowfocus']), prompt);
    report.ownedDialog = true;
    await step('confirm');
    if (choice === 'owner-quit') {
      await input(['key','Tab','Return']);
      await waitFor(() => child.exitCode !== null || child.signalCode !== null, 20000, 'owner quit');
      assert.equal(child.exitCode, 0);
      assert.equal(provider.requests.length, 2);
      await host.stop();
      await step('restore-interrupted-owner');
      const reopened = await launch('shared-reopened');
      try {
        const restored = reopened.page;
        await restored.getByTestId('runtime-local-task-row-' + task).click();
        await restored.getByTestId('message-user').filter({hasText:'Second owned request'}).waitFor();
        await active(restored, 'OWNED_WINDOW_COMPLETE_1');
        assert.equal(new URL(restored.url()).searchParams.get('taskId'), task);
        assert.equal(await restored.getByText(/OWNED_WINDOW_COMPLETE_2/).count(), 0);
        assert.equal(provider.requests.length, 2);
        await step('continue-interrupted-owner');
        await restored.getByTestId('chat-message-input').fill('Explicit question after shutdown');
        await restored.getByTestId('send-message-button').click();
        await active(restored, 'OWNED_WINDOW_COMPLETE_3');
        assert.equal(new URL(restored.url()).searchParams.get('taskId'), task);
        assert.equal(await restored.getByTestId('message-user').filter({hasText:'Second owned request'}).count(), 1);
        assert.equal(provider.requests.length, 3);
        assert.ok(latestUser(provider.requests[2]).includes('Explicit question after shutdown'));
        await invokeDesktopMenu(restored, 'quit').catch(() => {});
        await waitFor(() => reopened.child.exitCode !== null, 20000, 'reopened host quit');
        assert.equal(reopened.child.exitCode, 0);
        return { ...report, continuedAfterRestart:true, requests:provider.requests.length, noReplay:true };
      } finally {
        await reopened.stop();
      }
    } else if (choice === 'observer-cancel') {
      await input(['key','Escape']);
      await waitFor(async () => !(await windows()).includes(prompt), 5000, 'cancelled prompt');
      assert.equal(peer.isClosed(), false);
    } else {
      await input(['key','Tab','Return']);
      await waitFor(() => peer.isClosed(), 5000, 'observer closed');
    }
    report.closedBeforeCompletion = peer.isClosed();
    report.primaryWasClosed = page.isClosed();
    await step('confirm-result');
    assert.equal(await page.getByText(/OWNED_WINDOW_COMPLETE_2/).count(), 0);
    await step('owner-completes');
    await active(page, 'OWNED_WINDOW_COMPLETE_2');
    if (choice === 'observer-cancel') {
      await active(peer, 'OWNED_WINDOW_COMPLETE_2');
      await step('idle-observer-close');
      await peer.getByTestId('pause-response-button').waitFor({ state:'hidden' });
      await peer.evaluate(() => { void window.kcoderDesktopHost.windowAction('close'); });
      await waitFor(() => peer.isClosed(), 5000, 'idle observer closed');
      assert.equal(page.isClosed(), false);
      report.idleObserverClosed = true;
    }
    assert.equal(new URL(page.url()).searchParams.get('taskId'), task);
    assert.equal(await page.getByTestId('message-user').filter({hasText:'Second owned request'}).count(), 1);
    assert.equal(provider.requests.length, 2);
    report.noReplay = true;
    await step('quit');
    await invokeDesktopMenu(page, 'quit').catch(() => {});
    await waitFor(() => child.exitCode !== null, 20000, 'owned host quit');
    assert.equal(child.exitCode, 0);
    return { ...report, requests:provider.requests.length, exit:child.exitCode };
  } catch (error) {
    if (page.isClosed() && child.exitCode !== 0) {
      await waitFor(() => child.exitCode !== null || child.signalCode !== null, 3500, 'host exit').catch(() => {});
      await context.writeArtifactJson('unexpected-close.json', {
        ...report, code:child.exitCode, signal:child.signalCode,
        connected:host.browser.isConnected(), requests:provider.requests.length,
      });
    }
    throw error;
  } finally {
    await host.stop();
  }
});
