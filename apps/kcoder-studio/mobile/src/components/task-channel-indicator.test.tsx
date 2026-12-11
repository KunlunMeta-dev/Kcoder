import { createElement } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { TaskChannelIndicator } from './task-channel-indicator';
import { gatewayRequest } from '@/gateway/http';
import { notifyChannelBindings } from '@/gateway/channel-binding-events';
import type { GatewayProfile } from '@/gateway/types';

vi.mock('react-native', () => ({ View: 'View', Image: 'Image',
  AppState: { currentState: 'active', addEventListener: () => ({ remove: vi.fn() }) } }));
vi.mock('lucide-react-native', () => ({ Network: 'Network' }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: { textMuted: '#888' } }) }));
vi.mock('@/i18n', () => ({ t: (_key: string, params: { name: string }) => `Bound: ${params.name}` }));
vi.mock('@/gateway/http', () => ({ gatewayRequest: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const profile = { id: 'icons', baseUrl: 'https://icons.invalid', authorizationGeneration: 'a' } as GatewayProfile;
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

it('renders only the matching workspace, shares one read and removes the icon after unbind', async () => {
  vi.useFakeTimers();
  vi.mocked(gatewayRequest).mockResolvedValueOnce({ bindings: [{ serverId: 'local', workspacePath: '/one', threadId: 'thread', platform: 'qq', connectionLabel: 'QQ' }] })
    .mockResolvedValueOnce({ bindings: [] });
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => { tree = TestRenderer.create(createElement('rows', null,
    createElement(TaskChannelIndicator, { profile, serverId: 'local', workspacePath: '/one', threadId: 'thread' }),
    createElement(TaskChannelIndicator, { profile, serverId: 'local', workspacePath: '/two', threadId: 'thread' }))); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(gatewayRequest).toHaveBeenCalledTimes(1);
  const icons = tree.root.findAll(node => (node.type as unknown) === 'View');
  expect(icons).toHaveLength(1);
  expect(icons[0].props.accessibilityLabel).toBe('Bound: QQ');
  expect(tree.root.findByType('Image' as never).props.source.uri).toMatch(/^data:image\/svg\+xml/);
  await act(async () => { notifyChannelBindings(profile); await vi.advanceTimersByTimeAsync(1); });
  expect(tree.root.findAllByType('Image' as never)).toHaveLength(0);
  await act(async () => tree.unmount());
});

it('uses a neutral icon for an unknown platform and does not read while hidden', async () => {
  vi.useFakeTimers();
  vi.mocked(gatewayRequest).mockResolvedValue({ bindings: [{ serverId: 'local', workspacePath: '/one', threadId: 'thread', platform: 'unknown', connectionLabel: 'Bridge' }] });
  let tree!: TestRenderer.ReactTestRenderer;
  const props = { profile, serverId: 'local', workspacePath: '/one', threadId: 'thread' };
  await act(async () => { tree = TestRenderer.create(createElement(TaskChannelIndicator, { ...props, enabled: false })); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(gatewayRequest).not.toHaveBeenCalled();
  await act(async () => tree.update(createElement(TaskChannelIndicator, props)));
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(tree.root.findAllByType('Network' as never)).toHaveLength(1);
  await act(async () => tree.unmount());
});
