import { AppState } from 'react-native';
import { gatewayRequest } from '@/gateway/http';
import type { GatewayProfile } from '@/gateway/types';
import { subscribeChannelBindings } from '@/gateway/channel-binding-events';

export interface TaskChannelBinding {
  serverId: string;
  workspacePath: string;
  threadId: string;
  platform: string;
  connectionLabel: string;
}
export const taskChannelKey = (serverId: string, workspacePath: string, threadId: string) =>
  JSON.stringify([serverId, workspacePath, threadId]);
export const emptyChannelBindings: ReadonlyMap<string, TaskChannelBinding> = new Map();

export function readChannelBindings(value: unknown): ReadonlyMap<string, TaskChannelBinding> {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { bindings?: unknown }).bindings))
    throw new Error('Invalid channel bindings');
  const result = new Map<string, TaskChannelBinding>();
  for (const row of (value as { bindings: unknown[] }).bindings) {
    if (!row || typeof row !== 'object') throw new Error('Invalid channel binding');
    const binding = row as TaskChannelBinding;
    if (!['serverId', 'workspacePath', 'threadId', 'platform', 'connectionLabel'].every(key =>
      typeof binding[key as keyof TaskChannelBinding] === 'string')) throw new Error('Invalid channel binding');
    const key = taskChannelKey(binding.serverId, binding.workspacePath, binding.threadId);
    if (!result.has(key)) result.set(key, binding);
  }
  return result;
}

/** One read shared by all visible rows, with no polling or additional socket. */
export class ChannelBindingSource {
  value = emptyChannelBindings;
  private readonly listeners = new Set<() => void>();
  private controller = new AbortController();
  private reading = false;
  private again = false;
  private scheduled?: ReturnType<typeof setTimeout>;
  private stopEvents?: () => void;
  constructor(public profile: GatewayProfile) {}
  get observed() { return this.listeners.size > 0; }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) {
      this.controller = new AbortController();
      const appState = AppState.addEventListener('change', state => { if (state === 'active') this.schedule(); });
      const stop = subscribeChannelBindings(this.profile, () => this.schedule());
      this.stopEvents = () => { appState.remove(); stop(); };
      this.schedule();
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        this.controller.abort(); clearTimeout(this.scheduled); this.scheduled = undefined;
        this.stopEvents?.(); this.again = false; this.value = emptyChannelBindings;
      }
    };
  };
  snapshot = () => this.value;
  private publish(value: ReadonlyMap<string, TaskChannelBinding>) {
    this.value = value;
    for (const listener of this.listeners) listener();
  }
  private schedule() {
    if (AppState.currentState === 'background' || AppState.currentState === 'inactive') return;
    if (this.reading) { this.again = true; return; }
    if (this.scheduled !== undefined) return;
    this.scheduled = setTimeout(() => { this.scheduled = undefined; void this.read(); }, 0);
  }
  private async read() {
    if (!this.listeners.size) return;
    this.reading = true;
    const controller = this.controller;
    try {
      const value = await gatewayRequest<unknown>(this.profile, '/api/mobile/channel-bindings',
        { signal: controller.signal }, { responseBytes: 2 * 1024 * 1024 });
      if (!controller.signal.aborted) this.publish(readChannelBindings(value));
    } catch {
      // A failed or unsupported read cannot keep an old binding looking current.
      if (!controller.signal.aborted) this.publish(emptyChannelBindings);
    } finally {
      this.reading = false;
      if (this.again && this.listeners.size) { this.again = false; this.schedule(); }
    }
  }
}
