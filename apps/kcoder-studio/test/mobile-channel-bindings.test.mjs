import assert from 'node:assert/strict';
import test from 'node:test';
import { mobileChannelBindings } from '../src/mobile-channel-bindings.js';

test('mobile binding icons expose only authorized exact targets and omit channel configuration', () => {
  const rows = [
    { serverId: 'local', workspacePath: '/one', threadId: 'same' },
    { serverId: 'private', workspacePath: '/two', threadId: 'same', loginOwner: 'owner' },
    { serverId: 'private', workspacePath: '/two', threadId: 'other', loginOwner: 'peer' },
    { serverId: 'denied', workspacePath: '/one', threadId: 'same' },
    { serverId: 'removed', workspacePath: '/one', threadId: 'same' },
    { serverId: 'local', workspacePath: '/one', threadId: 'stale', loginOwner: 'old-owner' },
  ];
  const store = { connections: () => [{ id: 'connection', platform: 'qq', label: 'QQ', configuration: { secret: 'hidden' } }],
    chats: () => rows.map((target, id) => ({ id, binding: { target } })) };
  const servers = new Map([['local', {}], ['private', { security: {} }], ['denied', {}]]);
  const session = { allowedServerIds: new Set(['local', 'private', 'removed']) };
  const result = mobileChannelBindings(store, servers, session, 'owner');
  assert.deepEqual(result.bindings, rows.slice(0, 2).map(({ loginOwner: _, ...target }) =>
    ({ ...target, platform: 'qq', connectionLabel: 'QQ' })));
  assert.equal(JSON.stringify(result).includes('secret'), false);
  assert.equal(mobileChannelBindings(store, servers, session, null).bindings.length, 1);
});

test('a switched remote account cannot retain the previous principal’s binding icon', () => {
  const target = { serverId: 'private', workspacePath: '/two', threadId: 'same', loginOwner: 'owner', accountPrincipalId: 'original' };
  const store = { connections: () => [{ id: 'bot', platform: 'qq', label: 'QQ' }], chats: () => [{ binding: { target } }] };
  const servers = new Map([['private', { security: {} }]]);
  const session = { allowedServerIds: new Set(['private']) };
  assert.deepEqual(mobileChannelBindings(store, servers, session, 'owner', () => 'different').bindings, []);
  const current = mobileChannelBindings(store, servers, session, 'owner', () => 'original');
  assert.deepEqual(current.bindings, [{ serverId: 'private', workspacePath: '/two', threadId: 'same', platform: 'qq', connectionLabel: 'QQ' }]);
});
