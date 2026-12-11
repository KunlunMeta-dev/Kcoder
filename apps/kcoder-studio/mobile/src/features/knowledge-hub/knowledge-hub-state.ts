import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import {
  KNOWLEDGE_HUB_CHAT_EVENT,
  KNOWLEDGE_HUB_CONNECTION_CHANGED,
} from "../../../../shared/knowledgeHubMethods.mjs";
import {
  applyKnowledgeHubConnectionChange,
  issueKnowledgeHubFence,
  parseKnowledgeHubConnectionChanged,
  upsertKnowledgeHubConnection,
  type KnowledgeHubConnectionChangedEvent,
  type KnowledgeHubFailure,
  type KnowledgeHubRequestFence,
  type KnowledgeHubViewScope,
} from "../../../../shared/knowledgeHubLogic";
import {
  createKnowledgeHubChatStore,
  parseKnowledgeHubChatEvent,
  type KnowledgeHubChatTurn,
} from "../../../../shared/knowledgeHubChatStore";
import type { KnowledgeHubConnection } from "../../../../shared/generated/contracts";
import { SETTINGS_TARGET_CONNECTION_CLOSED } from "@/runtime/settings-target";

/** Live answers of this Mobile client; a UI projection of server-owned Q&A runs. */
export const knowledgeHubChatStore = createKnowledgeHubChatStore();

export function useKnowledgeHubChatTurn(key: string | null): KnowledgeHubChatTurn | null {
  return useSyncExternalStore(
    knowledgeHubChatStore.subscribe,
    () => (key ? knowledgeHubChatStore.get(key) : null),
    () => null,
  );
}

export function useKnowledgeHubChatVersion(): number {
  return useSyncExternalStore(knowledgeHubChatStore.subscribe, knowledgeHubChatStore.version, () => 0);
}

export type KnowledgeHubNotificationOutcome =
  | { kind: "chat" }
  | { kind: "connection"; event: KnowledgeHubConnectionChangedEvent }
  | { kind: "closed"; lost: boolean }
  | null;

/**
 * Route one runtime notification of `serverId`. Chat events feed the store; a closed
 * connection interrupts live answers, whose Gateway streams were detached with it.
 */
export function routeKnowledgeHubNotification(
  serverId: string,
  message: { method?: string; id?: unknown; params?: Record<string, unknown> },
  store = knowledgeHubChatStore,
): KnowledgeHubNotificationOutcome {
  if (message.id !== undefined) return null;
  const params = message.params ?? {};
  if (message.method === KNOWLEDGE_HUB_CHAT_EVENT) {
    const event = parseKnowledgeHubChatEvent(serverId, params);
    if (!event) return null;
    store.receive(event);
    return { kind: "chat" };
  }
  if (message.method === KNOWLEDGE_HUB_CONNECTION_CHANGED) {
    const event = parseKnowledgeHubConnectionChanged(serverId, params);
    return event ? { kind: "connection", event } : null;
  }
  if (message.method === SETTINGS_TARGET_CONNECTION_CLOSED) {
    store.interruptTransport(serverId);
    return { kind: "closed", lost: params.reason === "lost" };
  }
  return null;
}

export type KnowledgeHubConnectionsPhase = "loading" | "unsupported" | "ready" | "failed";

export interface KnowledgeHubConnectionsState {
  phase: KnowledgeHubConnectionsPhase;
  connections: KnowledgeHubConnection[];
  failure: KnowledgeHubFailure | null;
  failedAt: number | null;
}

export const initialKnowledgeHubConnections: KnowledgeHubConnectionsState = {
  phase: "loading",
  connections: [],
  failure: null,
  failedAt: null,
};

export type KnowledgeHubConnectionsAction =
  | { type: "loaded"; connections: KnowledgeHubConnection[] }
  | { type: "failed"; failure: KnowledgeHubFailure; at: number }
  | { type: "changed"; event: KnowledgeHubConnectionChangedEvent }
  | { type: "receipt"; connection: KnowledgeHubConnection }
  | { type: "forget"; connectionId: string };

/**
 * Target-side connection records. Notifications and authoritative receipts update the
 * projection; a failed reload keeps it and only records when it failed.
 */
export function knowledgeHubConnectionsReducer(
  state: KnowledgeHubConnectionsState,
  action: KnowledgeHubConnectionsAction,
): KnowledgeHubConnectionsState {
  switch (action.type) {
    case "loaded":
      return { phase: "ready", connections: action.connections, failure: null, failedAt: null };
    case "failed":
      if (action.failure.kind === "scopeChanged") return state;
      if (action.failure.kind === "unsupported")
        return { ...initialKnowledgeHubConnections, phase: "unsupported", failure: action.failure };
      return { ...state, phase: state.phase === "ready" ? "ready" : "failed", failure: action.failure, failedAt: action.at };
    case "changed":
      return state.phase !== "ready" ? state : { ...state, connections: applyKnowledgeHubConnectionChange(state.connections, action.event) };
    case "receipt":
      return { ...state, phase: "ready", connections: upsertKnowledgeHubConnection(state.connections, action.connection) };
    case "forget":
      return { ...state, connections: state.connections.filter(item => item.connectionId !== action.connectionId) };
  }
}

/**
 * Issue fences for asynchronous reads of one connection view. Every await re-checks the
 * component lifetime, target and connection projection before writing state.
 */
export function useKnowledgeHubFence(
  view: KnowledgeHubViewScope,
  isTargetCurrent: () => boolean,
  onAhead: () => void,
): () => KnowledgeHubRequestFence {
  const latest = useRef(view);
  const alive = useRef(true);
  const ahead = useRef(onAhead);
  useLayoutEffect(() => {
    latest.current = view;
    ahead.current = onAhead;
  });
  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  return useCallback(() => issueKnowledgeHubFence(
    () => latest.current,
    () => alive.current && isTargetCurrent(),
    () => ahead.current(),
  ), [isTargetCurrent]);
}
