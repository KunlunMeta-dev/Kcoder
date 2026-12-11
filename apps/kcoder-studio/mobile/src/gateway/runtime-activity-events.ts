import type { GatewayProfile } from './types';
import { profileAuthorizationScopeKey } from '@/state/profile-coordinator';

const listeners = new Map<string, Set<() => void>>();

export function notifyRuntimeActivity(profile: GatewayProfile): void {
  for (const listener of [...(listeners.get(profileAuthorizationScopeKey(profile)) ?? [])]) listener();
}

export function subscribeRuntimeActivity(profile: GatewayProfile, listener: () => void): () => void {
  const key = profileAuthorizationScopeKey(profile);
  let rows = listeners.get(key);
  if (!rows) { rows = new Set(); listeners.set(key, rows); }
  rows.add(listener);
  return () => { rows.delete(listener); if (!rows.size) listeners.delete(key); };
}
