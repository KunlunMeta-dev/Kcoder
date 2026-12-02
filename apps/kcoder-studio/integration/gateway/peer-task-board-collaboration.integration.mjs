import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, rename } from 'node:fs/promises';
import { startPeerSshTargets } from '../../e2e/harness/peer-ssh-targets.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';
import { openOwnedPeerBrowserRuntime } from '../../e2e/harness/peer-browser-runtime.mjs';
import { requireExecutable, runIntegration, waitFor } from '../../e2e/harness/run-context.mjs';

process.umask(0o077);
const COORDINATE = 'OWNED_BOARD_COORDINATE';
const READ_ONLY = 'OWNED_BOARD_READ_ONLY';
const REVOKE = 'OWNED_BOARD_READ_AFTER_REVOCATION';
const REQUEST = 'OWNED_BOARD_VERIFY_RELEASE';
const REPLY = 'OWNED_BOARD_VERIFIED_RELEASE';
const TARGET_CONTEXT = 'OWNED_BOARD_SSH_ORIGINAL_CONTEXT';
const ADVANCED = 'OWNED_BOARD_COORDINATOR_ADVANCED';
const SEND_ID = 'owned-board-handoff';
const REPLY_ID = 'owned-board-reply';
const finish = content => [{ delta: { content }, finishReason: 'stop' }];
const call = (id, name, args, ready) => [{ ready, delta: { role: 'assistant', tool_calls: [{
  index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
}] }, finishReason: 'tool_calls' }];

function toolText(messages, id) {
  const row = messages.findLast(message => message.role === 'tool' && message.tool_call_id === id);
  if (row) assert.equal(typeof row.content, 'string');
  return row?.content;
}

function result(messages, id) {
  const text = toolText(messages, id);
  if (text === undefined) return undefined;
  const first = text.indexOf('{'), last = text.lastIndexOf('}');
  assert.ok(first >= 0 && last > first, 'expected a structured original tool result');
  return JSON.parse(text.slice(first, last + 1));
}

function receivedReferences(messages) {
  return messages.flatMap(row => {
    const text = typeof row.content === 'string' ? row.content :
      Array.isArray(row.content) ? row.content.map(part => part.text ?? '').join('\n') : '';
    return text.split('\n').flatMap(line => {
      try {
        const value = JSON.parse(line.trim());
        return value?.kind === 'untrusted_peer_agent_reference' ? [value] : [];
      } catch { return []; }
    });
  });
}

await runIntegration(import.meta.url, {
  testId: 'agent-task-board-handoff-across-workspaces-and-ssh',
  tier: 'full-integration',
  modelPolicy: 'Owned HTTP login, real local and loopback SSH app-servers, deterministic SSE tool selection and original peer receipts.',
}, async context => {
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN, 'Native task board candidate');
  const sha256 = createHash('sha256').update(await readFile(binary)).digest('hex');
  assert.equal(sha256, process.env.KCODER_E2E_KCODER_BIN_SHA256);
  let sshThread, otherThread, localThread, sshAddress, board, contextRead, sent, received, replied, receipt, refused;
  let observedReadOnly = false, receiverObservedOrigin = false, allowReply = false, sourceDetached = false;
  let advanced = false;
  const used = new Set();
  const once = (id, name, args, ready) => {
    assert.ok(!used.has(id), 'the controlled agent does not replay completed tools');
    used.add(id);
    return call(id, name, args, ready);
  };
  const fixture = await startPeerSshTargets(context, binary, {
    wakeIdleTargets: ['peer-local', 'peer-ssh'],
    modelOptions: { responseSteps: ({ body }) => {
      const messages = body.messages;
      const transcript = JSON.stringify(messages);
      const refs = receivedReferences(messages);
      const incoming = refs.find(row => row.text === REQUEST);
      if (incoming) {
        received = incoming;
        replied = result(messages, REPLY_ID);
        if (replied) return finish('OWNED_BOARD_RECEIVER_FINISHED');
        assert.ok(incoming.sourceAddress && incoming.messageId, 'the original handoff must carry its routing references');
        const wakeBoard = result(messages, 'board-woken-recipient');
        if (!wakeBoard) return once('board-woken-recipient', 'ListTaskBoard', { scope: { kind: 'visible' } });
        assert.equal(wakeBoard.coverage, 'partial');
        assert.deepEqual(wakeBoard.items.map(row => row.threadId), [incoming.sourceThreadId],
          'an ownerless recipient sees the authenticated sender, not unrelated workspaces');
        receiverObservedOrigin = true;
        return once(REPLY_ID, 'SendSessionMessage', {
          targetAddress: incoming.sourceAddress, targetThreadId: incoming.sourceThreadId,
          clientMessageId: REPLY_ID, replyToMessageId: incoming.messageId, mode: 'wake_if_idle', text: REPLY,
        }, () => allowReply);
      }
      if (transcript.includes(REVOKE)) {
        refused = toolText(messages, 'board-revoked');
        if (refused !== undefined) return finish('OWNED_BOARD_REVOCATION_CHECKED');
        return once('board-revoked', 'ListTaskBoard', {
          scope: { kind: 'workspace', targetId: sshAddress.targetId, workspaceId: sshAddress.workspaceId },
        });
      }
      if (refs.some(row => row.text === REPLY)) {
        receipt = result(messages, 'board-original-receipt');
        if (!receipt) return once('board-original-receipt', 'GetSessionMessageReceipt', { clientMessageId: SEND_ID });
        advanced = true;
        return finish(ADVANCED);
      }
      if (transcript.includes(READ_ONLY)) {
        const local = result(messages, 'board-current-workspace');
        if (!local) return once('board-current-workspace', 'ListTaskBoard', {});
        assert.deepEqual(local.items.map(row => row.threadId), [localThread.id]);
        const wide = { scope: { kind: 'visible' }, limit: 1 };
        const first = result(messages, 'board-first-page');
        if (!first) return once('board-first-page', 'ListTaskBoard', wide);
        assert.ok(first.nextCursor && first.items.length === 1);
        const next = result(messages, 'board-next-page');
        if (!next) return once('board-next-page', 'ListTaskBoard', { ...wide, cursor: first.nextCursor });
        assert.equal(next.items.length, 1);
        assert.notEqual(next.items[0].threadId, first.items[0].threadId);
        observedReadOnly = true;
        return finish('OWNED_BOARD_READ_ONLY_CHECKED');
      }
      if (!transcript.includes(COORDINATE)) {
        return finish(transcript.includes('OWNED_TRANSPORT_SEED_peer-ssh') ? TARGET_CONTEXT : 'OWNED_BOARD_SEED');
      }
      board = result(messages, 'board-visible');
      if (!board) return once('board-visible', 'ListTaskBoard', { scope: { kind: 'visible' } });
      const row = board.items.find(item => item.threadId === sshThread.id);
      assert.ok(row?.address, 'the real SSH task must be found through ListTaskBoard');
      sshAddress = row.address;
      assert.ok(board.items.some(item => item.threadId === otherThread.id), 'the other local workspace must be observed');
      contextRead = toolText(messages, 'board-context');
      if (!contextRead) return once('board-context', 'ReadSession', { threadId: sshThread.id, targetAddress: sshAddress });
      assert.ok(contextRead.includes(TARGET_CONTEXT), 'ReadSession consumes the exact board address');
      sent = result(messages, SEND_ID);
      if (sent) return finish('OWNED_BOARD_COORDINATOR_WAITING');
      return once(SEND_ID, 'SendSessionMessage', {
        targetThreadId: sshThread.id, targetAddress: sshAddress, clientMessageId: SEND_ID, mode: 'wake_if_idle', text: REQUEST,
      });
    } },
  });

  async function readAccess(alias, mode) {
    const endpoint = fixture.endpoints.get(alias);
    const settings = JSON.parse(await readFile(endpoint.settings, 'utf8'));
    settings.cross_session_messages.read_access = mode;
    const temporary = await context.writeStateJson(alias + '-profile/board-' + mode + '.tmp', settings);
    await rename(temporary, endpoint.settings);
  }
  await readAccess('peer-local', 'same_account');
  await readAccess('peer-ssh', 'same_account');
  sshThread = await fixture.seed('peer-ssh');
  let source = fixture.clients.get('peer-local');
  let remote = fixture.clients.get('peer-ssh');
  const otherWorkspace = (await materializeWorkspace(context, 'minimal', { instanceId: 'board-other-local-workspace' })).path;
  await source.request('runtime.workspaces.open', { workspacePath: otherWorkspace });
  const other = await openOwnedPeerBrowserRuntime(context, fixture.gateway, { serverId: 'peer-local', workspace: otherWorkspace });
  otherThread = (await other.request('thread/start', {})).thread;
  const sourceThread = (await source.request('thread/start', {})).thread;
  async function turn(client, threadId, clientMessageId, text) {
    await client.request('turn/start', { threadId, clientMessageId, input: [{ type: 'text', text }] });
    await waitFor(async () => {
      const { receipt } = await client.request('turn/receipt/read', { threadId, clientMessageId });
      assert.ok(!['failed', 'interrupted'].includes(receipt?.status), 'owned turn failed for ' + clientMessageId);
      return receipt?.status === 'completed';
    }, 45_000, clientMessageId);
  }
  await turn(other, otherThread.id, 'owned-other-workspace-seed', 'OWNED_BOARD_OTHER_WORKSPACE');
  try {
    localThread = sourceThread;
    await turn(source, localThread.id, 'owned-local-workspace-seed', 'OWNED_BOARD_LOCAL_WORKSPACE');
    const probeThread = (await source.request('thread/start', {})).thread;
    const before = await remote.request('thread/read', { threadId: sshThread.id, limit: 64 });
    const beforeRequests = fixture.model.requests.length;
    await turn(source, probeThread.id, 'owned-read-only-board-observation', READ_ONLY);
    assert.equal(observedReadOnly, true);
    assert.equal(fixture.model.requests.length - beforeRequests, 4, 'three observations and one final answer belong to the initiating Agent only');
    const after = await remote.request('thread/read', { threadId: sshThread.id, limit: 64 });
    assert.deepEqual(after.messages, before.messages, 'board observation must not write or wake the original recipient');
    await remote.close();
    await turn(source, sourceThread.id, 'owned-board-coordinate', COORDINATE);
    await waitFor(() => sent && receiverObservedOrigin, 25_000, 'original handoff awaiting the held receiver reply');
    await source.close();
    sourceDetached = true;
    allowReply = true;
    await waitFor(() => advanced && sent && replied, 45_000, 'original SSH reply and coordinator progress');
    assert.equal(sent.clientMessageId, SEND_ID);
    assert.equal(received.messageId, sent.messageId);
    assert.equal(replied.replyToMessageId, sent.messageId);
    assert.equal(receiverObservedOrigin, true);
    assert.equal((receipt.receipt ?? receipt).messageId, sent.messageId);
    source = await openOwnedPeerBrowserRuntime(context, fixture.gateway, {
      serverId: 'peer-local', workspace: fixture.endpoints.get('peer-local').workspace,
    });
    assert.equal((await source.request('thread/resume', { threadId: sourceThread.id })).thread.id, sourceThread.id);
    const history = await source.request('thread/read', { threadId: sourceThread.id, limit: 64 });
    const replies = history.messages.filter(row => row.role === 'peer_agent' && row.content === REPLY);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].agentMessage.replyToMessageId, sent.messageId);
    remote = await openOwnedPeerBrowserRuntime(context, fixture.gateway, {
      serverId: 'peer-ssh', workspace: fixture.endpoints.get('peer-ssh').workspace,
    });
    assert.equal((await remote.request('thread/resume', { threadId: sshThread.id })).thread.id, sshThread.id);
    const recipientHistory = await remote.request('thread/read', { threadId: sshThread.id, limit: 64 });
    assert.equal(recipientHistory.messages.filter(row => row.role === 'peer_agent' && row.content === REQUEST).length, 1);
    await readAccess('peer-ssh', 'none');
    await turn(source, sourceThread.id, 'owned-board-revocation', REVOKE);
    assert.match(refused, /task_board_not_permitted/);
    assert.ok(fixture.model.requests.length <= 22, 'owned collaboration stays within its turn budget');
    return { actualLocalAndSsh: true, crossWorkspaceObserved: true, originalReplyVerified: true,
      agentAdvanced: advanced, sourceOnlyObservation: observedReadOnly, receiverObservedOrigin, sourceDetached, revocationObserved: true };
  } finally {
    await context.writeArtifactJson('agent-task-board-collaboration.json', {
      binarySha256: sha256, used: [...used], boardRows: board?.items.length ?? 0,
      observedWorkspaces: board?.scopes.length ?? 0, sentId: sent?.messageId ?? null,
      replyId: replied?.messageId ?? null, replyTo: replied?.replyToMessageId ?? null,
      advanced, observedReadOnly, receiverObservedOrigin, sourceDetached,
      revocationObserved: typeof refused === 'string' && refused.includes('task_board_not_permitted'),
      providerRequests: fixture.model.requests.length,
    });
  }
});
