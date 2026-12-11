import type { GatewayProfile, KCoderServer } from '@/gateway/types';
import type { WorkspaceOption } from '@/runtime/task-runtime/workspaces';
import { threadListReadOwner } from '@/runtime/thread-list-projection';
import { profileAuthorizationScopeKey } from '@/state/profile-coordinator';
import { metadataStorage } from './metadata-authority';
import { captureWorkspaceProfileIdentity, withWorkspaceProfileMetadata } from './workspace-profile-fence';

export const workspaceSidebarSnapshotPrefix = (profileId: string) =>
  `kcoder-studio:mobile-workspace-sidebar:v1:${encodeURIComponent(profileId)}:`;
const keyFor = (profile: GatewayProfile, server: KCoderServer) =>
  `${workspaceSidebarSnapshotPrefix(profile.id)}${encodeURIComponent(server.id)}`;
const scopeFor = (profile: GatewayProfile, server: KCoderServer) => JSON.stringify([
  profileAuthorizationScopeKey(profile), threadListReadOwner(profile, server), server.runtime, server.accountIdentity?.username,
]);
const maxBytes = 1024 * 1024;

/** Persist presentation fields only. This snapshot never authorizes a target or mutation. */
function optionsFrom(value: unknown): WorkspaceOption[] {
  if (!Array.isArray(value) || value.length > 1000) throw new Error('Invalid workspace snapshot');
  return value.map(row => {
    if (!row || typeof row.path !== 'string' || !row.path || typeof row.label !== 'string' ||
        (row.kind !== 'workspace' && row.kind !== 'worktree')) throw new Error('Invalid workspace option');
    const option: WorkspaceOption = { path: row.path, label: row.label, kind: row.kind };
    for (const key of ['projectKey', 'projectName'] as const) {
      if (row[key] !== undefined) {
        if (typeof row[key] !== 'string') throw new Error('Invalid workspace text');
        option[key] = row[key];
      }
    }
    for (const key of ['projectPinned', 'projectPinSupported', 'rootProject'] as const) {
      if (row[key] !== undefined) {
        if (typeof row[key] !== 'boolean') throw new Error('Invalid workspace pin');
        option[key] = row[key];
      }
    }
    if (row.projectPinnedOrder !== undefined) {
      if (!Number.isSafeInteger(row.projectPinnedOrder) || row.projectPinnedOrder < 0) throw new Error('Invalid pin order');
      option.projectPinnedOrder = row.projectPinnedOrder;
    }
    if (row.projectNameKey === 'currentComputer') option.projectNameKey = row.projectNameKey;
    if (row.projectRoots !== undefined) {
      if (!Array.isArray(row.projectRoots) || !row.projectRoots.every((root: unknown) => typeof root === 'string')) throw new Error('Invalid project roots');
      option.projectRoots = [...row.projectRoots];
    }
    return option;
  });
}

export async function loadWorkspaceSidebarSnapshot(profile: GatewayProfile, server: KCoderServer): Promise<WorkspaceOption[] | null> {
  const identity = captureWorkspaceProfileIdentity(profile), scope = scopeFor(profile, server), key = keyFor(profile, server);
  try {
    return await withWorkspaceProfileMetadata(identity, async authority => {
      const raw = await metadataStorage(authority).getItem(key);
      if (!raw || raw.length > maxBytes || scope !== scopeFor(profile, server)) return null;
      const saved = JSON.parse(raw);
      return saved.scope === scope ? optionsFrom(saved.options) : null;
    });
  } catch { return null; }
}

export async function saveWorkspaceSidebarSnapshot(profile: GatewayProfile, server: KCoderServer,
  options: readonly WorkspaceOption[], isCurrent: () => boolean): Promise<void> {
  const identity = captureWorkspaceProfileIdentity(profile), scope = scopeFor(profile, server), key = keyFor(profile, server);
  try {
    const raw = JSON.stringify({ scope, options: optionsFrom(options) });
    if (raw.length > maxBytes) return;
    await withWorkspaceProfileMetadata(identity, async authority => {
      const check = () => {
        if (!isCurrent() || scope !== scopeFor(profile, server)) throw new Error('Workspace snapshot owner changed');
      };
      await metadataStorage(authority, check).setItem(key, raw);
    });
  } catch { /* Optional local storage cannot turn a successful server read into a failure. */ }
}
