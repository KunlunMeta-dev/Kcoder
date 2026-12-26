import { useEffect, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import { GatewayRpcClient } from '@/gateway/rpc';
import type { GatewayProfile, KCoderServer } from '@/gateway/types';
import { subscribeRuntimeActivity } from '@/gateway/runtime-activity-events';
import { interactionServerIdentity } from '@/gateway/target-identity';
import { profileAuthorizationScopeKey } from '@/state/profile-coordinator';
import { createRuntimeActivityObserver } from './runtime-activity-observer';

/** Lists keep a single observer alive after their temporary pagers have closed. */
export function useRuntimeActivityRevision(profile: GatewayProfile | null, server: KCoderServer | undefined, enabled: boolean, reading: boolean): number {
  const [revision, setRevision] = useState(0);
  const latest = useRef({ profile, server, reading });
  latest.current = { profile, server, reading };
  const dirtyOwner = useRef<string | null>(null);
  const owner = profile && server ? JSON.stringify([
    profileAuthorizationScopeKey(profile), interactionServerIdentity(server), server.workspacePath, server.runtimeObservationModeV1 === true,
  ]) : null;
  const currentOwner = useRef({ owner, enabled });
  currentOwner.current = { owner, enabled };
  useEffect(() => {
    if (!enabled || !owner || !profile || !server) return;
    const observer = createRuntimeActivityObserver({
      connect: signal => {
        if (currentOwner.current.owner !== owner || !currentOwner.current.enabled)
          return Promise.reject(new Error('Runtime activity owner changed'));
        const { profile, server } = latest.current;
        return GatewayRpcClient.connect(profile!, server!, server!.workspacePath, 'runtime',
          { signal, priority: 'background', observeRuntimeActivity: true, runtimeMode: 'observe' });
      },
      changed: () => {
        if (currentOwner.current.owner !== owner || !currentOwner.current.enabled) return;
        if (latest.current.reading) dirtyOwner.current = owner;
        else setRevision(value => value + 1);
      },
    });
    const stop = subscribeRuntimeActivity(profile, observer.changed);
    const foreground = () => Platform.OS === 'web'
      ? (typeof document === 'undefined' || document.visibilityState !== 'hidden') &&
        (typeof navigator === 'undefined' || navigator.onLine !== false)
      : !AppState.currentState || AppState.currentState === 'active';
    const reconcile = () => foreground() ? observer.wake() : observer.sleep();
    const application = AppState.addEventListener('change', reconcile);
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      window.addEventListener('online', reconcile);
      window.addEventListener('offline', reconcile);
      window.addEventListener('pageshow', reconcile);
      window.addEventListener('pagehide', observer.sleep);
      document.addEventListener('visibilitychange', reconcile);
    }
    reconcile();
    return () => {
      stop(); application.remove(); observer.dispose();
      if (Platform.OS === 'web' && typeof window !== 'undefined') {
        window.removeEventListener('online', reconcile);
        window.removeEventListener('offline', reconcile);
        window.removeEventListener('pageshow', reconcile);
        window.removeEventListener('pagehide', observer.sleep);
        document.removeEventListener('visibilitychange', reconcile);
      }
    };
  // Token renewal within one authorization family keeps the existing observer.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, owner]);
  useEffect(() => {
    if (!reading && enabled && owner && dirtyOwner.current === owner) {
      dirtyOwner.current = null;
      setRevision(value => value + 1);
    }
    if (!enabled || dirtyOwner.current !== owner) dirtyOwner.current = null;
  }, [enabled, owner, reading]);
  return revision;
}
