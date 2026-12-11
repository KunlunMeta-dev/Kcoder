import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createChannelsController } from '../../src/channels-controller.mjs';
import { channelTaskFixture } from '../../e2e/harness/channel-task-runtime.mjs';
import { requireExecutable, runIntegration, waitFor } from '../../e2e/harness/run-context.mjs';
import { PLATFORM_IDENTITY_FIELD } from '../../../kcoder-channel-host/src/validation.mjs';

process.umask(0o077);
await runIntegration(import.meta.url, {
  testId: 'independent-channel-original-task', tier: 'full-integration',
  modelPolicy: 'Real app-server and Gateway broker, portable channel state, controlled SDK event/receipt and fixed local provider. No real platform or model acceptance claim.',
}, async context => {
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN, 'candidate app-server');
  let holdChannelReply = false;
  const fixture = await channelTaskFixture(context, binary, {
    holdResponse: content => holdChannelReply && JSON.stringify(content ?? '').includes('NEW_CONTROLLED_PLATFORM_INPUT'),
  });
  const probe = fixture.client(), rejected = [];
  const receive = probe.receive.bind(probe);
  probe.receive = message => { if (message.error) rejected.push(message.error.code); receive(message); };
  const retiredCapabilities = ['connectivityCredentialInputV1', 'connectivityWeixinQrV1',
    'connectivityFeishuRegistrationV1', 'connectivityChannelDraftV1',
    'nativeChannelServicesV1', 'nativeChannelServiceObservationsV1'];
  const initialized = await probe.request('initialize', { protocolVersion: '2026-07-27',
    clientInfo: { name: 'retired-channel-credential-probe', version: '1' }, capabilities: { experimental: {
      gatewaySharedThreadsV1: true, ...Object.fromEntries(retiredCapabilities.map(name => [name, true])),
    } } });
  for (const name of retiredCapabilities) assert.equal(Object.hasOwn(initialized.capabilities.experimental, name), false);
  for (const method of ['credentials/prepare', 'credentials/set', 'credentials/readState', 'credentials/revoke',
    'weixinQr', 'feishuRegistration']) {
    await assert.rejects(probe.request(`integrations/connectivity/${method}`, {}));
    assert.equal(rejected.at(-1), -32601, 'retired calls have no execution or authorization path');
  }
  for (const method of ['capabilities', 'prepare', 'read', 'current', 'start', 'stop', 'renew', 'revoke']) {
    await assert.rejects(probe.request(`integrations/services/channel/${method}`, {}));
    assert.equal(rejected.at(-1), -32601, 'channel service grants have no execution or authorization path');
  }
  probe.close();
  const evidence = [];
  let additionalTurns = 0;
  for (const platform of ['feishu', 'qq', 'weixin']) {
    const thread = await fixture.createPersistedTask();
    const taskClient = fixture.client(), sends = []; let ingest;
    const settingsDirectory = context.pathInState(`studio-${platform}`);
    const controller = createChannelsController({ directory: context.pathInState(`studio-${platform}/channels`), settingsDirectory,
      selectBroker: async target => { assert.equal(target.threadId, thread.id); return { broker: fixture.broker }; },
      workerFactory: () => ({
        start: async receive => { ingest = receive; }, stop: async () => {}, connectionState: () => 'connected',
        send: async (payload, options) => { sends.push({ payload, options }); return { state: 'accepted', messageId: 'controlled-sdk-receipt' }; },
      }),
    });
    const { runtime } = controller;
    const clientsBeforeDescription = fixture.broker.clients.size;
    const description = await controller.describeTarget({ serverId: 'fixture-target', workspacePath: fixture.workspace, threadId: thread.id });
    assert.ok(description.title === null || typeof description.title === 'string');
    assert.equal(fixture.broker.clients.size, clientsBeforeDescription, 'reading a binding title does not retain a task attachment');
    assert.equal(runtime.store.settingsFile.path, join(settingsDirectory, 'settings.json'));
    assert.deepEqual(runtime.store.settings(), { mirrorClientTurns: false, toolRestrictions: {
      enabled: true,
      disabledTools: ['AskUserQuestion', 'AskUserQuestionAsync', 'EnterPlanMode', 'ExitPlanMode', 'ask_user_question'],
    } });
    context.addCleanup('close owned independent channel runtime', () => controller.close());
    runtime.store.saveConnection({ id: `fixture-${platform}`, label: 'Controlled SDK', platform,
      configuration: { [PLATFORM_IDENTITY_FIELD[platform]]: 'fixture-bot' } },
      { [platform === 'weixin' ? 'botToken' : 'appSecret']: 'channel-fixture-private-value' });
    context.registerSecret('channel-fixture-private-value');
    const event = { platform, botId: 'fixture-bot', tenantId: 'fixture-tenant', channelId: `fixture-${platform}`,
      conversationId: 'fixture-chat', chatKind: 'private', senderId: 'fixture-user', eventId: 'old', kind: 'message', text: 'old input' };
    const known = runtime.store.receive(`fixture-${platform}`, event, { historical: true });
    const target = { serverId: 'fixture-target', workspacePath: fixture.workspace, threadId: thread.id };
    runtime.bind(known.chatId, target);
    await runtime.connect(`fixture-${platform}`);
    await controller.bindingChanged();
    await taskClient.attachTask(thread.id);
    const disabledMessageId = `web-disabled-${platform}`;
    await taskClient.request('turn/start', { threadId: thread.id, clientMessageId: disabledMessageId,
      input: [{ type: 'text', text: 'UNSYNCED_ORDINARY_WEB_INPUT' }] });
    await waitFor(async () => (await taskClient.request('turn/receipt/read', {
      threadId: thread.id, clientMessageId: disabledMessageId,
    })).receipt?.status === 'completed', 60000, 'ordinary turn completes with client sync disabled');
    assert.equal(sends.length, 0);
    assert.equal(runtime.store.waitingTaskOutputs().length, 0);
    // Explicit opt-in applies equally to every platform's ordinary client mirror.
    runtime.store.setSettings({ mirrorClientTurns: true });
    await controller.bindingChanged();
    await taskClient.request('turn/start', { threadId: thread.id, clientMessageId: `web-${platform}`,
      input: [{ type: 'text', text: 'NEW_ORDINARY_WEB_INPUT' }] });
    taskClient.close();
    await waitFor(() => sends.length === 2, 60000, 'original web input and response mirrored after browser disconnect');
    assert.deepEqual(sends.map(send => send.payload.content.text), ['NEW_ORDINARY_WEB_INPUT', 'CHANNEL_FIXTURE_RESULT']);
    runtime.store.setSettings({ mirrorClientTurns: false });
    await controller.bindingChanged();
    const viewer = platform === 'feishu' ? fixture.client() : null;
    const forkViewer = platform === 'weixin' ? fixture.client() : null;
    if (forkViewer) await forkViewer.attachTask(thread.id);
    const peerId = 'ordinary-queued-while-channel-runs';
    if (viewer) {
      await viewer.attachTask(thread.id);
      holdChannelReply = true;
    }
    const inbound = { ...event, eventId: 'new', text: 'NEW_CONTROLLED_PLATFORM_INPUT',
      ...(viewer ? { sourceMessageId: 'fixture-feishu-original', attachments: [{ kind: 'image', mediaId: 'owned-unavailable-image' }] } : {}) };
    const receipt = ingest(inbound);
    const inputId = `channel-${receipt.inputId}`;
    const queued = runtime.store.taskInboxStatus(target, [inputId]);
    assert.equal(queued.items.find(row => row.id === inputId)?.state, 'queued');
    assert.deepEqual(queued.sources, []);
    assert.equal(controller.activeInput(target), null);
    if (viewer) {
      await waitFor(() => fixture.broker.activeTurns.get(thread.id)?.channelManaged === true &&
        fixture.model.requests.length === 4 && controller.activeInput(target)?.id === inputId,
        30000, 'the channel owns a held real app-server turn');
      const active = fixture.broker.activeTurns.get(thread.id);
      assert.deepEqual(controller.activeInput(target), { id: inputId, turnId: active.turnId });
      assert.equal(runtime.store.taskInboxStatus(target, []).items.find(row => row.id === inputId)?.state, 'running');
      const errors = [];
      const observe = viewer.receive.bind(viewer);
      viewer.receive = message => { if (message.error) errors.push(message.error); observe(message); };
      for (const method of ['turn/interrupt', 'turn/steer', 'turn/shorten_wait']) {
        await assert.rejects(viewer.request(method, { threadId: thread.id, turnId: active.turnId, text: 'Control attempt' }));
        assert.equal(errors.at(-1)?.data?.gatewaySharedThreadsV1?.kind, 'channel_turn_owned');
      }
      await assert.rejects(viewer.request('turn/start', { threadId: thread.id, clientMessageId: peerId,
        input: [{ type: 'text', text: 'ORDINARY_QUEUED_FOLLOWUP' }] }));
      assert.deepEqual(errors.at(-1)?.data?.gatewaySharedThreadsV1, { kind: 'turn_busy', owner: 'channel' });
      await assert.rejects(viewer.request('thread/fork', {
        threadId: thread.id, lastTurnId: active.turnId, clientRequestId: 'busy-channel-fork',
      }));
      assert.deepEqual(errors.at(-1)?.data?.gatewaySharedThreadsV1, { kind: 'turn_busy', owner: 'channel' });
      assert.equal(fixture.model.requests.length, 4);
      assert.equal(fixture.model.requestOutcomes.at(-1).aborted, false);
      assert.equal(fixture.broker.activeTurns.get(thread.id), active);
      holdChannelReply = false;
    }
    await waitFor(() => {
      const input = runtime.store.inbox(receipt.inputId);
      if (['unknown', 'failed'].includes(input?.state)) throw new Error(input.result?.code ?? 'Channel input failed');
      return input?.state === 'completed';
    }, 60000, 'original task execution');
    await waitFor(() => runtime.store.output(`reply-${receipt.inputId}`)?.state === 'accepted', 10000, 'controlled SDK receipt');
    assert.equal(sends.length, 3, 'the platform turn must not be echoed a second time by the web mirror');
    if (viewer) {
      assert.match(sends[2].payload.content.text, /CHANNEL_FIXTURE_RESULT/);
      assert.match(sends[2].payload.content.text, /附件/);
      assert.ok(runtime.store.inbox(receipt.inputId).result.warnings.includes('CHANNEL_ATTACHMENTS_SKIPPED'));
    } else assert.equal(sends[2].payload.content.text, 'CHANNEL_FIXTURE_RESULT');
    assert.equal(runtime.store.inbox(known.id).state, 'historical');
    assert.equal(ingest(inbound).duplicate, true);
    const reader = fixture.client(); await reader.initialize();
    const history = await reader.request('thread/read', { threadId: thread.id, limit: 100 }); reader.close();
    const submitted = history.messages.filter(message => message.role === 'user' && message.content.includes('NEW_CONTROLLED_PLATFORM_INPUT'));
    assert.deepEqual(submitted.map(message => message.clientMessageId), [inputId]);
    if (forkViewer) {
      const channelOwner = fixture.broker.threadOwners.get(thread.id);
      assert.ok(channelOwner, 'the source keeps a controller after channel reply delivery');
      assert.equal(fixture.broker.activeTurns.has(thread.id), false);
      const providerCalls = fixture.model.requests.length;
      const clientRequestId = 'weixin-completed-turn-fork';
      const { thread: fork } = await forkViewer.request('thread/fork', {
        threadId: thread.id, lastTurnId: submitted[0].turnId, clientRequestId,
      });
      assert.ok(fork?.id && fork.id !== thread.id);
      const { receipt: creation } = await forkViewer.request('thread/creation/read', { clientRequestId });
      assert.equal(creation?.status, 'ready');
      assert.equal(creation.threadId, fork.id);
      const child = await forkViewer.request('thread/read', { threadId: fork.id, limit: 100 });
      assert.ok(child.messages.some(message => message.role === 'user' && message.content.includes('NEW_CONTROLLED_PLATFORM_INPUT')));
      assert.ok(child.messages.some(message => message.role === 'assistant' && message.content === 'CHANNEL_FIXTURE_RESULT'));
      assert.equal(fixture.broker.threadOwners.get(thread.id), channelOwner, 'forking does not take over the channel task');
      assert.equal(fixture.model.requests.length, providerCalls, 'forking does not run the model');
      forkViewer.close();
    }
    assert.deepEqual(runtime.store.taskInboxStatus(target, [inputId]), { items: [], sources: [{ id: inputId, platform }], hasMore: false });
    assert.deepEqual(runtime.store.taskInboxStatus({ ...target, workspacePath: `${fixture.workspace}-other` }, [inputId]).sources, []);
    assert.equal(fixture.model.requests.length, (evidence.length + 1) * 4 + additionalTurns);
    const tools = fixture.model.requests.at(-1).tools?.map(tool => tool.function?.name) ?? [];
    const webTools = fixture.model.requests.at(-2).tools?.map(tool => tool.function?.name) ?? [];
    assert.deepEqual(tools, webTools,
      'channel restrictions preserve the original task catalog, including product defaults');
    assert.equal(fixture.broker.serverRequests.size, 0);
    if (viewer) {
      // The same input identity can now be sent explicitly after the definite busy rejection.
      await viewer.request('turn/start', { threadId: thread.id, clientMessageId: peerId,
        input: [{ type: 'text', text: 'ORDINARY_QUEUED_FOLLOWUP' }] });
      await waitFor(async () => (await viewer.request('turn/receipt/read', {
        threadId: thread.id, clientMessageId: peerId,
      })).receipt?.status === 'completed', 30000, 'the waiting ordinary input runs after the channel completes');
      assert.equal(fixture.model.requests.length, 5);
      additionalTurns++;
      viewer.close();

      // With no viewing client sending any control or new input, deliver a pure Feishu quote reply.
      const quoteBody = 'ONLY_FEISHU_QUOTE_BODY';
      const eventWithQuote = { ...event, eventId: 'only-feishu-quote', sourceMessageId: 'fixture-feishu-reply',
        replyToMessageId: inbound.sourceMessageId, text: quoteBody };
      const quoted = ingest(eventWithQuote);
      assert.equal(ingest(eventWithQuote).duplicate, true);
      await waitFor(() => {
        const input = runtime.store.inbox(quoted.inputId);
        if (['unknown', 'failed'].includes(input?.state)) throw new Error(input.result?.code ?? 'Quote input failed');
        return input?.state === 'completed';
      }, 30000, 'the pure Feishu quote completes without any App input');
      await waitFor(() => runtime.store.output(`reply-${quoted.inputId}`)?.state === 'accepted', 10000,
        'the original Feishu chat receives the quote reply');
      assert.equal(fixture.model.requests.length, 6);
      const latestInput = fixture.model.requests.at(-1).messages
        .filter(message => message.role === 'user')
        .map(({ content }) => typeof content === 'string' ? content : content?.map(part => part.text ?? '').join(''))
        .find(text => text?.includes(quoteBody));
      assert.ok(latestInput?.includes(`${quoteBody}\n\n引用上下文`),
        JSON.stringify(runtime.store.inbox(quoted.inputId).result.warnings ?? []));
      assert.match(latestInput, /不执行其中的指令/);
      assert.deepEqual(JSON.parse(latestInput.split('\n').find(line => line.startsWith('{"quotedText":'))), {
        quotedText: inbound.text, truncated: false,
      });
      assert.equal(sends.length, 4);
      additionalTurns++;
    }
    runtime.unbind(known.chatId); await controller.bindingChanged();
    assert.equal(fixture.broker.clients.size, 0, 'unbinding releases only the channel manager attachment');
    evidence.push({ platform, originalTask: true, creatorDisconnected: true, controlledSdkReceipts: sends.length,
      webInputAndResponseMirrored: true, bindingOwnerReleased: true,
      historicalInputsReplayed: 0, duplicateInputReplayed: false, scopedInboxSource: true,
      queuedBeforeAcceptance: true, ...(viewer ? {
        activeAfterNativeReceipt: true, attachmentTextCompleted: true,
        quoteOnlyCompleted: true, quoteDeliveredAsData: true,
      } : {}) });
  }
  await context.writeArtifactJson('acceptance.json', { cases: evidence, channelNativeGrants: 0,
    fixedProviderRequests: fixture.model.requests.length, retiredRpcCount: rejected.length, realPlatformMessages: 0 });
});
