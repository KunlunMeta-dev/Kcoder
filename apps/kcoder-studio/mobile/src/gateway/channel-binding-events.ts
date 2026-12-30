import type { GatewayProfile } from './types';

export const mobileChannelObserverId = `mobile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
export const channelBindingScope = (profile: GatewayProfile) => JSON.stringify([
  profile.id, profile.baseUrl, profile.authMode, profile.authorizationGeneration, profile.deviceId,
]);
const listeners = new Map<string, Set<() => void>>();
export function notifyChannelBindings(profile: GatewayProfile): void {
  for (const listener of listeners.get(channelBindingScope(profile)) ?? []) listener();
}
export function subscribeChannelBindings(profile: GatewayProfile, listener: () => void): () => void {
  const key = channelBindingScope(profile);
  let rows = listeners.get(key);
  if (!rows) { rows = new Set(); listeners.set(key, rows); }
  rows.add(listener);
  return () => { rows.delete(listener); if (!rows.size) listeners.delete(key); };
}
