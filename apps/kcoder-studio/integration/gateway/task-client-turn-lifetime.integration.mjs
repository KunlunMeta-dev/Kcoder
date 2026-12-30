import assert from 'node:assert/strict';
import { readFile, readlink, writeFile } from 'node:fs/promises';
import { nativeCodeFixture, startNativeCodeGateway, pollNative } from '../../e2e/harness/native-code-service.mjs';
import { startTaskClientLifetimeProvider } from '../../e2e/harness/task-client-lifetime-provider.mjs';
import { closeRpcAndWait, gatewayRpcUrl, initializeRpc, openRpc } from '../../e2e/harness/rpc.mjs';
import { login } from '../../e2e/harness/http.mjs';
import { requireExecutable, runIntegration } from '../../e2e/harness/run-context.mjs';
import { prepareProjectRemoval, readOriginalProjectHistory } from './task-client-project-removal.mjs';

const verifySidebarRemoval = process.env.KCODER_E2E_VARIANT_ID === 'project-removal-active-shared-viewers';
process.umask(0o077);
await runIntegration(import.meta.url, {
  testId: 'original-task-session-attachment-policy', tier: 'full-integration',
  modelPolicy: verifySidebarRemoval
    ? 'Actual app-server, Gateway, shared clients and ordinary Chromium sidebar. One held synthetic response protects the original turn during project removal.'
    : 'Actual app-server, Gateway, shared clients and original task history with controlled streams for detached completion, explicit interruption and continuation.',
  processSignalTimeoutMs: 45_000,
}, async context => {
  assert.equal(process.platform, 'linux');
  assert.ok(process.getuid() > 0);
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN, 'normal app-server image');
  const provider = await startTaskClientLifetimeProvider(context);
  const fixture = await nativeCodeFixture(context, binary);
  // Make an accidental fallback to the previous user service fail in this fixture.
  fixture.env.XDG_RUNTIME_DIR = fixture.root;
  fixture.env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${fixture.root}/no-user-service-bus`;
  const settings = JSON.parse(await readFile(fixture.settings, 'utf8'));
  settings.providers['owned-code'].endpoint = provider.endpoint;
  settings.providers['owned-code'].chat_protocol = 'minimax';
  await writeFile(fixture.settings, JSON.stringify(settings), { mode: 0o600 });
  const experimental = { sessionLifetimeV1: true, gatewaySharedThreadsV1: true, taskSourcesV1: true,
    threadRuntimeHandoffV1: true, interactionBindingV1: true, threadCreationReceiptsV1: true };
  const first = await startNativeCodeGateway(context, fixture, 'client-turn-gateway', { experimental });
  const created = await first.rpc('thread/start', { clientRequestId: `lifetime-${context.seed}` });
  const threadId = created.thread.id;
  async function appServerChildren() {
    const gatewayPid = first.gateway.child.pid;
    const children = (await readFile(`/proc/${gatewayPid}/task/${gatewayPid}/children`, 'utf8')).trim().split(/\s+/);
    const owned = [];
    for (const pid of children.filter(Boolean)) {
      try {
        const [program, raw] = await Promise.all([
          readlink(`/proc/${pid}/exe`),
          readFile(`/proc/${pid}/cmdline`, 'utf8'),
        ]);
        if (program === fixture.binary && raw.split('\0').includes('app-server')) owned.push(Number(pid));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return owned;
  }
  async function appServerChild() {
    const children = await appServerChildren();
    assert.equal(children.length, 1, 'Gateway owns exactly one app-server for this workspace before the browser connects');
    return children[0];
  }
  const appServerPid = await appServerChild();
  const startIdentity = async () => (await readFile(`/proc/${appServerPid}/stat`, 'utf8')).split(') ').at(-1).split(' ')[19];
  const processStarted = verifySidebarRemoval ? await startIdentity() : null;
  const removeProject = verifySidebarRemoval
    ? await prepareProjectRemoval(context, first.gateway, fixture.workspace)
    : null;

  const cookie = await login(first.gateway.baseUrl, first.gateway.authToken);
  context.registerSecret(cookie);
  async function viewer(label) {
    const client = await openRpc(gatewayRpcUrl(first.gateway, 'local', 'cookie-auth'),
      { headers: { Cookie: cookie, Origin: first.gateway.baseUrl } });
    context.addCleanup(`close task lifetime viewer ${label}`, () => closeRpcAndWait(client));
    await initializeRpc(client, label, experimental);
    await client.request('thread/resume', { threadId }, 60_000);
    await client.request('gateway/thread/attach', { threadId, viewId: label });
    return client;
  }
  const departedViewer = await viewer('lifetime-idle-viewer');
  const survivor = await viewer('lifetime-surviving-viewer');
  const heldInput = { threadId, clientMessageId: `lifetime-hold-${context.seed}`,
    input: [{ type: 'text', text: 'LIFETIME_HOLD' }] };
  const start = await first.rpc('turn/start', heldInput);
  const userEvent = (turnId, clientMessageId) => ({ method, params }) =>
    method === 'item/started' && params?.threadId === threadId && params.turnId === turnId
    && params.item?.type === 'userMessage' && params.item.content?.clientMessageId === clientMessageId;
  const heldEvent = userEvent(start.turn.id, heldInput.clientMessageId);
  const heldMessages = await Promise.all([departedViewer, survivor].map(client =>
    client.waitFor(heldEvent, 30_000, 'the original committed input on an idle peer')));
  assert.equal(heldMessages[0].params.item.id, heldMessages[1].params.item.id);
  await pollNative(() => provider.attempts.length === 1, 'the original controlled stream');
  if (removeProject) {
    const previous = await readOriginalProjectHistory(fixture, threadId);
    await removeProject();
    const childrenAfterRemoval = await appServerChildren();
    assert.ok(childrenAfterRemoval.includes(appServerPid), 'sidebar removal must preserve the same app-server PID');
    assert.equal(await startIdentity(), processStarted);
    const identity = { threadId, clientMessageId: heldInput.clientMessageId };
    const { receipt: running } = await survivor.request('turn/receipt/read', identity);
    assert.equal(running.turnId, start.turn.id);
    assert.equal(running.status, 'running');
    assert.equal(provider.attempts[0].closed, false, 'sidebar removal must preserve the original model stream');
    const stillOnDisk = await readOriginalProjectHistory(fixture, threadId);
    assert.equal(stillOnDisk.file, previous.file);
    assert.ok(stillOnDisk.bytes.subarray(0, previous.bytes.length).equals(previous.bytes));

    provider.completeDetached();
    const sameTurn = frame => frame.method === 'turn/completed' && frame.params?.threadId === threadId &&
      frame.params?.turnId === start.turn.id;
    const terminal = await Promise.all([departedViewer, survivor].map(client =>
      client.waitFor(sameTurn, 30_000, 'shared viewer sees the original completed turn')));
    assert.ok(terminal.every(frame => frame.params.turn.status === 'completed'));
    const receipt = await pollNative(async () => {
      const value = (await survivor.request('turn/receipt/read', identity)).receipt;
      assert.equal(value.turnId, start.turn.id);
      return value.status === 'completed' ? value : null;
    }, 'committed original receipt after project removal');
    const duplicate = await survivor.request('turn/start', heldInput, 30_000)
      .then(value => ({ value }), error => ({ error }));
    if (duplicate.error) assert.match(duplicate.error.message, /was already committed/);
    else assert.equal(duplicate.value.turn.id, start.turn.id);
    const history = await first.rpc('thread/read', { threadId });
    assert.equal(history.thread.id, threadId);
    assert.deepEqual(history.messages.filter(message => message.role === 'user').map(message => message.id),
      [heldMessages[0].params.item.id]);
    assert.equal(history.messages.filter(message => message.role === 'assistant' &&
      message.content === 'LIFETIME_DETACHED_COMPLETED').length, 1);
    const committed = await readOriginalProjectHistory(fixture, threadId);
    assert.equal(committed.file, previous.file);
    assert.ok(committed.bytes.subarray(0, previous.bytes.length).equals(previous.bytes));
    assert.ok((await appServerChildren()).includes(appServerPid));
    assert.equal(await startIdentity(), processStarted);
    assert.equal(provider.attempts.length, 1);
    assert.equal(survivor.messages().filter(heldEvent).length, 1);
    assert.equal(survivor.messages().filter(sameTurn).length, 1);
    const result = { originalThreadId: threadId, originalTurnId: receipt.turnId, clientMessageId: identity.clientMessageId,
      originalAppServerPid: appServerPid, appServerPidsAfterRemoval: childrenAfterRemoval, sameAppServer: true, sidebarRemovedAfterReload: true,
      workspaceDirectoryAndMarkerPreserved: true, transcriptIsOriginalAppend: true, transcriptSha256: committed.sha256,
      committedOnce: true, completionViewers: 2, modelRequests: 1, nativeSha256: fixture.imageSha256 };
    await context.writeArtifactJson('project-removal-held-turn-receipt.json', result);
    return result;
  }
  await closeRpcAndWait(departedViewer);
  const stillRunning = await survivor.request('thread/read', { threadId }, 60_000);
  assert.equal(stillRunning.thread.id, threadId);
  assert.equal(provider.attempts[0].closed, false,
    'An idle peer disconnect must not cancel the actual input owner');
  await closeRpcAndWait(first.client);
  await new Promise(resolve => setTimeout(resolve, 4000));
  assert.equal(provider.attempts[0].closed, false,
    'The submitting client may leave while a legitimate viewer remains attached');
  const observer = await openRpc(gatewayRpcUrl(first.gateway, 'local', 'cookie-auth'),
    { headers: { Cookie: cookie, Origin: first.gateway.baseUrl } });
  context.addCleanup('close detached history observer', () => closeRpcAndWait(observer));
  await initializeRpc(observer, 'lifetime-read-only-observer', experimental);
  await observer.request('thread/read', { threadId }, 60_000);
  await closeRpcAndWait(survivor);
  // An ordinary Studio task stays with its original host. The grace period for
  // source-bound work does not apply to these ordinary user inputs.
  const detached = await pollNative(async () => {
    const status = await observer.request('thread/lifetime/read', { threadId });
    return status.attachedClients === 0 ? status : null;
  }, 'zero attached clients on the running task');
  assert.equal(detached.setting.mode, 'background');
  assert.equal(detached.backgroundAuthorized, true);
  assert.equal(detached.reconnectGraceMs, 0);
  await new Promise(resolve => setTimeout(resolve, 4000));
  const running = await observer.request('turn/receipt/read', { threadId, clientMessageId: heldInput.clientMessageId });
  assert.equal(running.receipt.turnId, start.turn.id);
  assert.equal(running.receipt.status, 'running');
  assert.equal(provider.attempts[0].closed, false);
  provider.completeDetached();
  const observedStatuses = {};
  async function settledReceipt(input, turnId, label) {
    const trace = observedStatuses[label] = [];
    return pollNative(async () => {
      const { receipt } = await observer.request('turn/receipt/read', {
        threadId, clientMessageId: input.clientMessageId,
      });
      if (!receipt) return null;
      assert.equal(receipt.turnId, turnId);
      if (trace.at(-1) !== receipt.status) {
        trace.push(receipt.status);
        await context.writeProgressJson('observed-statuses.json', observedStatuses);
      }
      // An accepted stop may be visible before the original attempt is durably settled.
      return ['completed', 'interrupted', 'failed'].includes(receipt.status) ? receipt : null;
    }, label);
  }
  const terminal = await settledReceipt(heldInput, start.turn.id, 'detachedCompletion');
  assert.equal(terminal.turnId, start.turn.id);
  assert.equal(terminal.status, 'completed');
  assert.equal((await observer.request('thread/lifetime/read', { threadId })).attachedClients, 0);
  assert.equal(provider.attempts.length, 1);
  assert.equal(await appServerChild(), appServerPid,
    'Detachment preserves the original app-server and lease');
  const reopened = await viewer('lifetime-reopened-viewer');
  async function verifyDuplicate(input, turnId, count) {
    const duplicate = await reopened.request('turn/start', input, 60_000)
      .then(value => ({ value }), error => ({ error }));
    if (duplicate.error) assert.match(duplicate.error.message, /was already committed/);
    else assert.equal(duplicate.value.turn.id, turnId);
    assert.equal(provider.attempts.length, count, 'A client cannot replay an already committed input');
  }
  await verifyDuplicate(heldInput, start.turn.id, 1);
  const cancelInput = { threadId, clientMessageId: `lifetime-cancel-${context.seed}`,
    input: [{ type: 'text', text: 'LIFETIME_HOLD_FOR_INTERRUPT' }] };
  const cancel = await reopened.request('turn/start', cancelInput);
  const cancelMessage = await reopened.waitFor(userEvent(cancel.turn.id, cancelInput.clientMessageId),
    30_000, 'committed input before explicit interruption');
  await pollNative(() => provider.attempts[1]?.hold, 'the second controlled stream');
  const interruptAt = performance.now();
  assert.equal((await reopened.request('turn/interrupt', { threadId, turnId: cancel.turn.id })).interrupted, true);
  const interrupted = await settledReceipt(cancelInput, cancel.turn.id, 'explicitInterrupt');
  const receiptMs = Math.round(performance.now() - interruptAt);
  assert.equal(interrupted.turnId, cancel.turn.id);
  assert.equal(interrupted.status, 'interrupted');
  const ended = await reopened.waitFor(message => message.method === 'turn/completed' &&
    message.params?.turnId === cancel.turn.id, 30_000, 'the original interrupt completion notification');
  assert.equal(ended.params.turn.status, 'interrupted');
  const completionMs = Math.round(performance.now() - interruptAt);
  await pollNative(() => provider.attempts[1].closed, 'the explicitly cancelled model transport');
  await verifyDuplicate(cancelInput, cancel.turn.id, 2);
  const nextClientMessageId = `lifetime-next-${context.seed}`;
  const next = await reopened.request('turn/start', { threadId,
    clientMessageId: nextClientMessageId, input: [{ type: 'text', text: 'LIFETIME_NEXT' }] }, 60_000);
  const nextEvent = userEvent(next.turn.id, nextClientMessageId);
  const nextMessage = await reopened.waitFor(nextEvent, 30_000, 'the next original committed input');
  const finished = await reopened.waitFor(message => message.method === 'turn/completed'
    && message.params?.turnId === next.turn.id, 60_000, 'the surviving client turn');
  assert.equal(finished.params.turn.status, 'completed');
  const history = await reopened.request('thread/read', { threadId }, 60_000);
  assert.equal(history.thread.id, threadId);
  assert.deepEqual(history.messages.filter(message => message.role === 'user').map(message => message.id),
    [heldMessages[0].params.item.id, cancelMessage.params.item.id, nextMessage.params.item.id]);
  assert.equal(survivor.messages().filter(heldEvent).length, 1);
  assert.equal(reopened.messages().filter(nextEvent).length, 1);
  assert.equal(reopened.messages().filter(heldEvent).length, 0);
  assert.equal(history.messages.filter(message => message.role === 'assistant'
    && message.content === 'LIFETIME_PEER_COMPLETED').length, 1);
  assert.equal(history.messages.filter(message => message.role === 'assistant'
    && message.content === 'LIFETIME_DETACHED_COMPLETED').length, 1);
  assert.equal(provider.attempts.length, 3);
  await context.writeArtifactJson('original-client-turn-lifetime-result.json', {
    originalTask: threadId, normalImage: fixture.imageSha256,
    idlePeerDisconnectPreservedTurn: true, submitterDisconnectWithPeerContinued: true,
    continuedWithoutAttachments: true, detachedCompletionPreserved: true, readOnlyObserverWasNotAnAttachment: true,
    explicitInterruptSettled: true, detached, observedStatuses, receiptMs, completionMs,
    reattachDidNotReplayCancelledInput: true,
    idlePeersSawSameCommittedInput: true, duplicateInputWasNotReplayed: true, historyKeptInputOrder: true,
    sameGatewayAppServerAndOriginalTask: true, gatewayPid: first.gateway.child.pid, appServerPid, survivingClientCompletedNextTurn: true,
    originalHistoryPreserved: true, modelRequests: provider.attempts.length,
    realModel: false, realPlatform: false, channelExecutionTested: false,
  });
  await closeRpcAndWait(reopened);
  await closeRpcAndWait(observer);
});
