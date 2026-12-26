import { beforeEach, expect, it, vi } from 'vitest';
import type { GatewayProfile, KCoderServer } from '@/gateway/types';
import type { WorkspaceOption } from '@/runtime/task-runtime/workspaces';
import { installBrowserProfileFixture } from '@/test/browser-profile-fixture';
import { loadWorkspaceSidebarSnapshot, saveWorkspaceSidebarSnapshot, workspaceSidebarSnapshotPrefix } from './workspace-sidebar-snapshot';
import { profileScopedStorageKeysForProfile } from './workspace-preferences';

const data = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: vi.fn(async (key: string) => data.get(key) ?? null),
  setItem: vi.fn(async (key: string, value: string) => { data.set(key, value); }),
} }));
const profile = { id: 'snapshot', baseUrl: 'https://fixture.invalid', authorizationGeneration: 'family', deviceId: 'phone' } as GatewayProfile;
const server = { id: 'local', runtime: 'kcoder', transport: 'local', workspacePath: '/repo' } as KCoderServer;
const options: WorkspaceOption[] = [{ path: '/repo', kind: 'workspace', label: 'Project', projectKey: 'root',
  projectName: 'Project', projectPinned: true, projectPinnedOrder: 3, projectPinSupported: true, rootProject: true }];
beforeEach(() => { data.clear(); installBrowserProfileFixture([profile]); });

it('restores the complete project presentation, including root pin and order, after module reload', async () => {
  await saveWorkspaceSidebarSnapshot(profile, server, options, () => true);
  vi.resetModules();
  const { loadWorkspaceSidebarSnapshot: reload } = await import('./workspace-sidebar-snapshot');
  expect(await reload(profile, server)).toEqual(options);
  expect(JSON.stringify([...data.values()])).not.toContain('accessToken');
});

it('replaces a pin from authoritative results and retains an explicitly empty registry', async () => {
  await saveWorkspaceSidebarSnapshot(profile, server, options, () => true);
  const unpinned = [{ ...options[0], projectPinned: false, projectPinnedOrder: undefined }];
  await saveWorkspaceSidebarSnapshot(profile, server, unpinned, () => true);
  expect(await loadWorkspaceSidebarSnapshot(profile, server)).toEqual(unpinned);
  await saveWorkspaceSidebarSnapshot(profile, server, [], () => true);
  expect(await loadWorkspaceSidebarSnapshot(profile, server)).toEqual([]);
});

it('does not reuse another authorization, device, target account, endpoint or workspace', async () => {
  await saveWorkspaceSidebarSnapshot(profile, server, options, () => true);
  for (const peer of [{ ...profile, authorizationGeneration: 'other' }, { ...profile, deviceId: 'other' }, { ...profile, baseUrl: 'https://other.invalid' }]) {
    installBrowserProfileFixture([peer]);
    expect(await loadWorkspaceSidebarSnapshot(peer, server)).toBeNull();
  }
  installBrowserProfileFixture([profile]);
  for (const peer of [{ ...server, workspacePath: '/other' }, { ...server, host: 'other' },
    { ...server, accountIdentity: { principalId: 'other', username: 'peer', role: 'member' } }]) {
    expect(await loadWorkspaceSidebarSnapshot(profile, peer)).toBeNull();
  }
});

it('rejects late writes and removed/replaced profile owners without losing the last valid snapshot', async () => {
  await saveWorkspaceSidebarSnapshot(profile, server, options, () => true);
  await saveWorkspaceSidebarSnapshot(profile, server, [], () => false);
  expect(await loadWorkspaceSidebarSnapshot(profile, server)).toEqual(options);
  installBrowserProfileFixture([{ ...profile, authorizationGeneration: 'new' }]);
  await saveWorkspaceSidebarSnapshot(profile, server, [], () => true);
  expect(await loadWorkspaceSidebarSnapshot(profile, server)).toBeNull();
  installBrowserProfileFixture([profile]);
  expect(await loadWorkspaceSidebarSnapshot(profile, server)).toEqual(options);
});

it('ignores corrupt cache and selects only this profile for cleanup', async () => {
  await saveWorkspaceSidebarSnapshot(profile, server, options, () => true);
  const [key] = [...data.keys()];
  const peer = `${workspaceSidebarSnapshotPrefix('peer')}local`;
  expect(profileScopedStorageKeysForProfile([key, peer], profile.id)).toEqual([key]);
  const saved = JSON.parse(data.get(key)!);
  data.set(key, JSON.stringify({ ...saved, options: [{ ...options[0], projectPinned: 'true' }] }));
  expect(await loadWorkspaceSidebarSnapshot(profile, server)).toBeNull();
  data.set(key, '{');
  expect(await loadWorkspaceSidebarSnapshot(profile, server)).toBeNull();
});
