import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { startSourceDesktop, invokeDesktopMenu } from './source-desktop.mjs';
import { createStorageNativeInput, waitForStorageNativeWindow } from './desktop-storage-operation.mjs';
import { requireExecutable, waitFor } from './run-context.mjs';
import { openProject } from './team-workspace-observation.mjs';
import { desktopOwner, reconnectDesktopGateway } from '../../desktop/independent-gateway.mjs';

export function unattendedApproval() {
  const probe = {
    denied: undefined,
    holdAfterDecision(results) {
      const result = results.find(row => row.tool_call_id === 'owned_write');
      probe.denied = !!result && /denied|declin|refused|not approved|拒绝|未批准|无权/i.test(JSON.stringify(result.content));
      // Keep this exact turn open until the desktop takes it back. A model's
      // textual claim cannot be substituted for its recorded tool outcome.
      return [{ ready: () => false, delta: { role: 'assistant', content: 'held' } }];
    },
  };
  return probe;
}

export async function verifyIndependentGateway({ session, projectTitle, context, counts, plan, observedRun, release, finished,
  variant, approvalProbe }) {
  const { desktop, desktopOptions, page, origin } = session;
  const root = desktopOptions.env.KCODER_STUDIO_DATA_DIR;
  assert.equal(root, context.pathInState('team-gateway'));
  const desktopRoot = context.pathInState(desktopOptions.label + '-profile');
  const input = createStorageNativeInput(context, {
    display: desktopOptions.ownedDisplay, label: 'independent-gateway',
    xdotool: await requireExecutable(process.env.KCODER_E2E_XDOTOOL_BIN || '/usr/bin/xdotool', 'owned native confirmation'),
  });
  const dialog = async (host, cancel = false) => {
    const id = await waitForStorageNativeWindow(input, '^KCoder Studio · Gateway$', context.abortSignal);
    assert.match(id, /^\d+$/);
    assert.equal(Number(await input(['getwindowpid', id])), host().pid);
    await input(['windowfocus', '--sync', id]);
    assert.equal(await input(['getwindowfocus']), id);
    await input(cancel ? ['key', 'Escape'] : ['key', 'Tab', 'Return']);
  };
  const reachable = async () => {
    try { return (await fetch(origin + '/livez', { signal: AbortSignal.timeout(1000) })).ok; }
    catch { return false; }
  };
  const quit = async host => {
    await invokeDesktopMenu(host.page, 'quit').catch(error => { if (!host.page.isClosed()) throw error; });
    await waitFor(() => host.child.exitCode === 0, 25_000, 'ordinary quit', 100, context.abortSignal);
    assert.equal(await reachable(), false);
  };
  const checkAbsent = () => assert.rejects(access(join(desktopOptions.workspace, 'snake.html')), { code: 'ENOENT' });
  if (variant === 'workspace-quit-desktop') {
    await quit(desktop);
    release();
    await checkAbsent();
    observedRun.assertStarted(counts, 1);
    assert.equal(finished(), false);
    return context.writeArtifactJson('ordinary-quit.json', { stopped: true, run: observedRun.evidence() });
  }
  let revoked = false;
  context.addCleanup('revoke owned independent Gateway', async () => {
    if (revoked || !await reachable()) return;
    await reconnectDesktopGateway({ root, decide: () => 'stop',
      scope: desktopOwner({ dataRoot: desktopOptions.profile, desktopRoot, gatewayRoot: root }) });
    await waitFor(async () => !await reachable(), 5000, 'independent Gateway cleanup');
  }, { timeoutMs: 32_000 });
  await invokeDesktopMenu(page, 'quitWithGateway');
  await dialog(() => desktop.child, true);
  assert.equal(desktop.child.exitCode, null);
  await invokeDesktopMenu(page, 'quitWithGateway');
  await dialog(() => desktop.child);
  await waitFor(() => desktop.child.exitCode === 0, 12_000, 'explicit desktop exit', 100, context.abortSignal);
  assert.equal(await reachable(), true);
  assert.equal(finished(), false);
  const reads = counts['team/run/read'] ?? 0;
  release();
  if (approvalProbe) {
    await waitFor(() => approvalProbe.denied !== undefined, 18_000, 'unattended permission decision', 100, context.abortSignal);
    assert.equal(approvalProbe.denied, true);
    await checkAbsent();
  } else await waitFor(finished, 65_000, 'real handoff with Electron exited', 100, context.abortSignal);
  assert.equal(counts['team/run/read'] ?? 0, reads);
  assert.equal(counts['team/run/start'], 1);
  assert.equal(await reachable(), true);
  const label = 'team-restored';
  const [restored] = await Promise.all([
    startSourceDesktop(context, { ...desktopOptions, label, desktopProfile: desktopRoot }),
    dialog(() => context.processes.get(label).child),
  ]);
  assert.equal(new URL(restored.page.url()).origin, origin);
  restored.page.on('websocket', socket => {
    const methods = new Map();
    socket.on('framesent', ({ payload }) => {
      const msg = JSON.parse(String(payload));
      if (msg.method === 'team/run/read' || msg.method === 'team/run/start') {
        methods.set(msg.id, msg.method);
        counts[msg.method] = (counts[msg.method] ?? 0) + 1;
      }
    });
    socket.on('framereceived', ({ payload }) => {
      const msg = JSON.parse(String(payload));
      if (methods.has(msg.id)) observedRun.observe(methods.get(msg.id), msg.result);
    });
  });
  await restored.page.waitForLoadState('load');
  await restored.page.getByTestId('task-workspace-button').waitFor({ timeout: 30_000 });
  await restored.page.reload({ waitUntil: 'domcontentloaded' });
  const execution = await openProject(restored.page, projectTitle);
  if (approvalProbe) {
    await execution.locator('[data-member-state="running"]').waitFor({ timeout: 20_000 });
    observedRun.assertStarted(counts, 1);
    await checkAbsent();
  } else {
    await execution.getByText(/所有成员的本轮执行已结束|All member turns ended/).waitFor({ timeout: 20_000 });
    observedRun.assertCompleted(counts, plan);
  }
  await restored.page.screenshot({ path: context.pathInArtifacts('restored-team.png') });
  await quit(restored);
  if (approvalProbe) await checkAbsent();
  revoked = true;
  await context.writeArtifactJson('independent-gateway.json', {
    desktopQuitBeforeRelease: true, offlineHandoff: !approvalProbe, unattendedWriteDenied: approvalProbe?.denied,
    restoredOriginalOrigin: true, foregroundQuitStoppedHost: true, counts, run: observedRun.evidence(),
  });
}
