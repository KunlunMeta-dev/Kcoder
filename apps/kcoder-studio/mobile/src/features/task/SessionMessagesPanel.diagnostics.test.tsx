import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { TaskRuntime } from '@/runtime/task-runtime';
import { SessionMessagesPanel } from './SessionMessagesPanel';

const store = vi.hoisted(() => ({ snapshot: {} as Record<string, unknown>, listeners: new Set<() => void>(), copy: vi.fn(async () => true) }));
vi.mock('../../../../shared/agentMessageController', () => ({ AgentMessageController: class {
  getSnapshot = () => store.snapshot;
  subscribe = (listener: () => void) => { store.listeners.add(listener); return () => store.listeners.delete(listener); };
  activate() {} dispose() {} async load() {} canSend() { return false; } retryCandidate() { return undefined; }
}, agentMessageTargetKey: () => 'unused' }));
vi.mock('react-native', () => ({ Pressable: 'Pressable', Text: 'Text', TextInput: 'TextInput', View: 'View' }));
vi.mock('expo-clipboard', () => ({ setStringAsync: store.copy }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'unused' }));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/i18n', () => ({ t: (key: string) => key }));
vi.mock('@/components/ui', () => ({ Button: 'Button' }));
vi.mock('@/storage/agent-message-journal', () => ({ mobileAgentMessageJournal: vi.fn() }));
vi.mock('@/runtime/task-runtime/agent-message-navigation', () => ({ resolveAgentMessageNavigation: vi.fn() }));
vi.mock('./TaskMenu', () => ({ TaskMenuSheet: 'TaskMenuSheet' }));
vi.mock('./taskStyles', () => ({ useTaskAppearance: () => ({ styles: {}, colors: {} }) }));
let renderer: ReactTestRenderer | undefined;
const errorLog = vi.spyOn(console, 'error').mockImplementation((...args) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) throw Error(args.map(String).join(' ')); });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => {
  store.listeners.clear(); store.copy.mockClear();
  store.snapshot = { loading: false, busy: false, targets: [], observations: [], absent: [], draft: '', mode: 'enqueue_only', error: 'read_failed', readDiagnostic: { stage: 'policy', reason: 'unknown' } };
});
afterEach(async () => { await act(async () => renderer?.unmount()); renderer = undefined; });
afterAll(() => { errorLog.mockRestore(); delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT; });
const node = (id: string) => renderer!.root.findAll(value => typeof value.type === 'string' && value.props.testID === id)[0];
async function mount() { await act(async () => { renderer = create(<SessionMessagesPanel task={{ disposed: false } as TaskRuntime} current={() => true} onClose={vi.fn()} />); }); }
async function publish(update: Record<string, unknown>) { await act(async () => { store.snapshot = { ...store.snapshot, ...update }; store.listeners.forEach(listener => listener()); }); }

test('Mobile safe details are selectable and copy only fixed stage/reason, then hide values during refresh', async () => {
  await mount();
  await act(async () => node('session-message-diagnostic-open').props.onPress());
  expect(node('session-message-diagnostic-text').props.selectable).toBe(true);
  expect(node('session-message-diagnostic-text').props.children).toBe('session_messages_read\nstage: policy\nreason: unknown');
  await act(async () => node('session-message-diagnostic-copy').props.onPress());
  expect(store.copy).toHaveBeenCalledWith('session_messages_read\nstage: policy\nreason: unknown');
  await publish({ error: undefined, loading: true });
  expect(node('session-message-diagnostic-text').props.children).toBe('peer_messages.diagnostic.unavailable');
  expect(node('session-message-diagnostic-copy').props.disabled).toBe(true);
});

test('Mobile trigger retains its 44px slot while becoming inaccessible after success', async () => {
  await mount(); const slot = node('session-message-diagnostic-slot');
  expect(slot.props.style.height).toBe(44);
  await publish({ error: undefined, loading: true });
  expect(node('session-message-diagnostic-slot').props.style).toEqual({ height: 44, opacity: 0 });
  expect(node('session-message-diagnostic-slot').props.importantForAccessibility).toBe('no-hide-descendants');
  await publish({ loading: false, readDiagnostic: undefined });
  expect(node('session-message-diagnostic-slot').props.style.height).toBe(44);
});

test('Mobile rejects private data added to an otherwise plausible diagnostic', async () => {
  store.snapshot.readDiagnostic = { stage: 'policy', reason: 'unknown', identity: 'PRIVATE_FIXTURE_IDENTITY' };
  await mount(); await act(async () => node('session-message-diagnostic-open').props.onPress());
  expect(node('session-message-diagnostic-text').props.children).toBe('session_messages_read\nstage: unknown\nreason: unknown');
  await act(async () => node('session-message-diagnostic-copy').props.onPress());
  expect(store.copy).toHaveBeenCalledWith('session_messages_read\nstage: unknown\nreason: unknown');
});

test('Mobile keeps terminal delivery distinct from a pending or completed response', async () => {
  await mount();
  const show = (status: string, response: string) => publish({
    observations: [{ clientMessageId: 'owned-id', targetThreadId: 'receiver', receipt: { status, response: { status: response } } }],
  });
  for (const status of ['pending', 'completed', 'no_response', 'interrupted']) {
    await show('applied', status);
    expect(JSON.stringify(renderer?.toJSON())).toContain('peer_messages.response.' + status);
  }
  for (const status of ['rejected', 'expired']) {
    await show(status, 'pending');
    const view = JSON.stringify(renderer?.toJSON());
    expect(view).not.toContain('peer_messages.response.pending');
    expect(view).toContain('peer_messages.receipt.' + status);
  }
});

test('Mobile offers one completion notice only for a negotiated target', async () => {
  await mount();
  await publish({ policy: { enabled: true, wakeIdle: false }, support: { messages: true } });
  expect(node('session-message-final')).toBeUndefined();
  await publish({ support: { messages: true, finalResponse: true } });
  expect(node('session-message-final').props.disabled).toBe(true);
  await publish({ selected: { threadId: 'target' } });
  expect(node('session-message-final').props.accessibilityState).toEqual({ checked: false, disabled: false });
  await publish({ requestFinal: true, busy: true });
  expect(node('session-message-final').props.accessibilityState).toEqual({ checked: true, disabled: true });
});
