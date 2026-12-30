import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  hasRunningAnswer,
  knowledgeHubFailureKindOf,
  savedCopyArrived,
  turnKnowledgeBases,
  visibleHistory,
  type KnowledgeHubFailure,
  type KnowledgeHubRequestFence,
} from "../../../../shared/knowledgeHubLogic";
import { chatTurnKey, isLiveTurn, type KnowledgeHubChatTurn } from "../../../../shared/knowledgeHubChatStore";
import { createKnowledgeHubSessionPager } from "../../../../shared/knowledgeHubSessionPager";
import type {
  KnowledgeHubChatMessage,
  KnowledgeHubChatSession,
  KnowledgeHubKnowledgeBase,
} from "../../../../shared/generated/contracts";
import { classifyMobileKnowledgeHubFailure } from "./knowledge-hub-api";
import { knowledgeHubChatStore as store, useKnowledgeHubChatTurn, useKnowledgeHubChatVersion } from "./knowledge-hub-state";
import type { KnowledgeHubViewContext } from "./knowledge-hub-view";
import { isKnowledgeHubAccessLost, isKnowledgeHubReplayUnavailable } from "./knowledge-hub-text";

export const MAX_QUERY_CHARS = 2000;
/** Wait for the screen's reconnect before attaching an answer whose connection dropped. */
const REATTACH_DELAY_MS = 1_500;

type MessagesState = { scope: string; sessionId: string; items: KnowledgeHubChatMessage[]; next: string | null };

/**
 * Workspace Q&A state for one knowledge base: server-owned sessions and messages, a live
 * answer per session from the shared store, and reconnection. Every awaited result passes
 * the view fence; a question is never resent after an unknown outcome.
 */
export function useKnowledgeHubChat(context: KnowledgeHubViewContext, kb: KnowledgeHubKnowledgeBase, appActive: boolean, retrySupported = false) {
  const { api, serverId, connectionId, connectionRevision, workspaceId, fence, onFailure } = context;
  const scopeKey = `${serverId}\u0000${connectionId}\u0000${workspaceId}`;
  const messageScope = `${scopeKey}\u0000${connectionRevision}`;
  const sessionPager = useMemo(() => createKnowledgeHubSessionPager({
    serverId, connectionId, workspaceId, revision: connectionRevision,
  }), [serverId, connectionId, workspaceId, connectionRevision]);
  const { page: sessions, failure: sessionsFailure, loading: sessionsLoading } = useSyncExternalStore(
    sessionPager.subscribe, sessionPager.getSnapshot, sessionPager.getSnapshot,
  );
  const [selectedId, setSelectedId] = useState<string | null>(() => store.rememberedSession(scopeKey));
  const [messages, setMessages] = useState<MessagesState | null>(null);
  const [messagesFailure, setMessagesFailure] = useState<KnowledgeHubFailure | null>(null);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [sendingScope, setSendingScope] = useState<string | null>(null);
  const sending = sendingScope === messageScope;
  const [notice, setNotice] = useState<KnowledgeHubFailure | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const turnKey = selectedId ? chatTurnKey(serverId, connectionId, selectedId) : null;
  const turn = useKnowledgeHubChatTurn(turnKey);
  useKnowledgeHubChatVersion();
  const live = store.liveSessions(serverId, connectionId);
  const messagesTicket = useRef(0);
  const selected = useRef(selectedId);
  const attempted = useRef(new Set<string>());
  const autoReattached = useRef(new Set<string>());

  const select = useCallback((sessionId: string | null) => {
    if (selected.current !== sessionId) {
      selected.current = sessionId;
      ++messagesTicket.current;
      setLoadingMessages(false);
      setMessagesFailure(null);
    }
    setSelectedId(sessionId);
    store.rememberSession(scopeKey, sessionId);
    setNotice(null);
  }, [scopeKey]);

  const report = useCallback((cause: unknown, scope: KnowledgeHubRequestFence): KnowledgeHubFailure | null => {
    if (!scope.current()) return null;
    const failure = classifyMobileKnowledgeHubFailure(cause);
    if (failure.kind === "scopeChanged") return null;
    onFailure(failure);
    return failure;
  }, [onFailure]);

  const loadSessions = useCallback((cursor: string | null = null) => sessionPager.load(
    cursor,
    fence(),
    next => api.listSessions({ connectionId, pageSize: 50, ...(next === null ? {} : { cursor: next }) }),
    report,
  ), [api, connectionId, fence, report, sessionPager]);
  useEffect(() => { void loadSessions(); }, [loadSessions]);

  const loadMessages = useCallback(async (sessionId: string, before: string | null = null) => {
    if (selected.current !== sessionId) return null;
    const request = ++messagesTicket.current;
    const scope = fence();
    setLoadingMessages(true);
    try {
      const result = await api.messages({ connectionId, sessionId, pageSize: 30, ...(before ? { before } : {}) });
      if (request !== messagesTicket.current || selected.current !== sessionId || !scope.accept(result)) return null;
      setMessages(previous => ({
        scope: messageScope,
        sessionId,
        items: before && previous?.scope === messageScope && previous.sessionId === sessionId
          ? [...result.items, ...previous.items] : result.items,
        next: result.nextCursor ?? null,
      }));
      setMessagesFailure(null);
      return result.items;
    } catch (cause) {
      if (request !== messagesTicket.current) return null;
      const failure = report(cause, scope);
      if (failure) {
        if (isKnowledgeHubAccessLost(failure)) {
          const key = chatTurnKey(serverId, connectionId, sessionId);
          const streamId = store.get(key)?.streamId;
          if (streamId) void api.detach(streamId).catch(() => {});
          store.drop(key);
          setMessages(previous => previous?.sessionId === sessionId ? null : previous);
        }
        setMessagesFailure(failure);
      }
      return null;
    } finally {
      if (request === messagesTicket.current && scope.current()) setLoadingMessages(false);
    }
  }, [api, connectionId, fence, messageScope, report, serverId]);

  const recoverStreamBoundary = useCallback((sessionId: string, failure: KnowledgeHubFailure) => {
    const replayUnavailable = isKnowledgeHubReplayUnavailable(failure.error);
    if (!replayUnavailable && !isKnowledgeHubAccessLost(failure)) return false;
    const turn = store.get(chatTurnKey(serverId, connectionId, sessionId));
    if (turn?.streamId) void api.detach(turn.streamId).catch(() => {});
    if (turn) store.drop(turn.key);
    if (selected.current !== sessionId) return true;
    ++messagesTicket.current;
    setMessages(previous => previous?.sessionId === sessionId ? null : previous);
    setLoadingMessages(false);
    if (replayUnavailable) {
      setNotice(failure);
      void loadMessages(sessionId);
    } else {
      setMessagesFailure(failure);
    }
    return true;
  }, [api, connectionId, loadMessages, serverId]);

  /**
   * Attach to a run that is still generating, e.g. after a reload, a dropped connection or a
   * start whose outcome is unknown (`unknownOutcome` is then shown if nothing is running).
   */
  const attach = useCallback(async (sessionId: string, carry: KnowledgeHubChatTurn | null, unknownOutcome: KnowledgeHubFailure | null = null) => {
    const scope = fence();
    const local = store.begin({ serverId, connectionId, workspaceId, sessionId, question: null, carry });
    try {
      const result = await api.attach({ connectionId, sessionId, afterSeq: local.lastSeq });
      if (!scope.accept(result)) {
        if (result.streamId) void api.detach(result.streamId).catch(() => {});
        store.drop(local.key);
        return;
      }
      if (!result.active || !result.streamId) {
        // Nothing is running any more: the saved messages are authoritative.
        store.drop(local.key);
        void loadMessages(sessionId);
        if (unknownOutcome) setNotice(unknownOutcome);
        return;
      }
      store.bind(local.key, result.streamId);
    } catch (cause) {
      const failure = report(cause, scope);
      if (!failure) { store.drop(local.key); return; }
      if (recoverStreamBoundary(sessionId, failure)) return;
      store.update(local.key, current => ({
        ...current,
        status: carry ? "interrupted" : "failed",
        interruption: carry?.interruption ?? null,
        transportLost: false,
        failure,
      }));
    }
  }, [api, connectionId, fence, loadMessages, recoverStreamBoundary, report, serverId, workspaceId]);

  const boundaryError = turn?.interruption ?? null;
  const boundaryFailure = useMemo<KnowledgeHubFailure | null>(() => {
    if (!boundaryError) return null;
    const failure = { kind: knowledgeHubFailureKindOf(boundaryError), error: boundaryError, message: boundaryError.message };
    return isKnowledgeHubReplayUnavailable(boundaryError) || isKnowledgeHubAccessLost(failure) ? failure : null;
  }, [boundaryError]);
  useEffect(() => {
    if (selectedId && boundaryFailure) {
      onFailure(boundaryFailure);
      recoverStreamBoundary(selectedId, boundaryFailure);
    }
  }, [boundaryFailure, onFailure, recoverStreamBoundary, selectedId]);

  // Load the selected session and reconnect to a run that is still generating.
  useEffect(() => {
    if (!selectedId) return;
    const sessionId = selectedId;
    let active = true;
    void loadMessages(sessionId).then(items => {
      if (!active || !items) return;
      const current = store.get(chatTurnKey(serverId, connectionId, sessionId));
      const session = sessions?.items.find(item => item.id === sessionId);
      if (isLiveTurn(current) || attempted.current.has(sessionId) || !hasRunningAnswer(session, items)) return;
      attempted.current.add(sessionId);
      void attach(sessionId, current?.status === "interrupted" ? current : null);
    });
    return () => { active = false; };
    // Sessions are read at load time; reloading them must not reload the messages.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, loadMessages, attach, serverId, connectionId]);

  // A finished answer is re-read from the server; the saved copy then replaces the live one.
  const turnStatus = turn?.status;
  useEffect(() => {
    if (!turn || turnStatus !== "complete") return;
    const { sessionId, key } = turn;
    void loadMessages(sessionId).then(items => {
      const latest = store.get(key);
      if (items && latest && savedCopyArrived(latest, items)) store.drop(key);
    });
    void loadSessions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turnStatus, turn?.key]);

  // A dropped connection detached the stream: attach again once, from the last applied seq.
  const lostKey = turn?.status === "interrupted" && turn.transportLost ? `${turn.key}:${turn.startedAt}:${turn.lastSeq}` : null;
  useEffect(() => {
    if (!lostKey || !appActive || !turn || autoReattached.current.has(lostKey)) return;
    const carry = turn;
    const timer = setTimeout(() => {
      autoReattached.current.add(lostKey);
      void attach(carry.sessionId, carry);
    }, REATTACH_DELAY_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lostKey, appActive]);

  const reconnect = async () => {
    if (!turn) return;
    setReconnecting(true);
    try { await attach(turn.sessionId, turn); } finally { setReconnecting(false); }
  };

  const currentPage = messages?.scope === messageScope && messages.sessionId === selectedId ? messages : null;
  const currentMessages = currentPage?.items ?? [];
  const latestMessage = currentMessages.at(-1);
  const previousQuestion = currentMessages.findLast(message => message.role === "user");
  const retryable = retrySupported && !boundaryFailure && !messagesFailure && !loadingMessages &&
    !isLiveTurn(turn) && latestMessage?.role === "assistant" && latestMessage.status === "failed" && previousQuestion?.content
    && !latestMessage.references.some(reference => reference.available === false)
    ? { messageId: latestMessage.id, query: previousQuestion.content }
    : null;

  const send = async (query: string, clearDraft: () => void, restoreDraft: (query: string) => void, retryMessageId?: string) => {
    const kbIds = turnKnowledgeBases([kb.id], [kb.id]);
    if (!query || query.length > MAX_QUERY_CHARS || sending || isLiveTurn(turn) || boundaryFailure) return;
    if (retryMessageId && (!selectedId || retryable?.messageId !== retryMessageId)) return;
    const scope = fence();
    setSendingScope(messageScope);
    setNotice(null);
    let sessionId = selectedId;
    try {
      if (!sessionId) {
        const created = await api.createSession({ connectionId, kbIds });
        if (!scope.accept(created)) return;
        sessionId = created.session.id;
        const needsHistory = sessionPager.getSnapshot().page === null;
        sessionPager.updateItems(items => [created.session, ...items.filter(item => item.id !== created.session.id)]);
        if (needsHistory) void loadSessions();
        attempted.current.add(sessionId);
        setMessages({ scope: messageScope, sessionId, items: [], next: null });
        select(sessionId);
      }
      const local = store.begin({ serverId, connectionId, workspaceId, sessionId, question: retryMessageId ? null : query });
      if (retryMessageId) store.update(local.key, current => ({ ...current, assistantMessageId: retryMessageId }));
      clearDraft();
      try {
        const started = await api.start({ connectionId, sessionId, query, ...(retryMessageId ? { retryMessageId } : { kbIds }) });
        if (!scope.accept(started) || !started.streamId) {
          if (started.streamId) void api.detach(started.streamId).catch(() => {});
          store.drop(local.key);
          return;
        }
        store.bind(local.key, started.streamId);
      } catch (cause) {
        const failure = report(cause, scope);
        if (!failure) { store.drop(local.key); return; }
        if (recoverStreamBoundary(sessionId, failure)) return;
        if (retryMessageId && failure.kind === "conflict") {
          store.drop(local.key);
          setNotice(failure);
          void loadMessages(sessionId);
          return;
        }
        store.update(local.key, current => ({ ...current, status: "failed", failure }));
        // The outcome is unknown and the run may exist: attach if it is generating, otherwise
        // read the saved messages. Never resend the question.
        if (failure.kind === "timeout") void attach(sessionId, null, failure);
        else restoreDraft(query);
      }
    } catch (cause) {
      const failure = report(cause, scope);
      if (failure) setNotice(failure);
    } finally {
      setSendingScope(current => current === messageScope ? null : current);
    }
  };

  const retry = async () => {
    if (retryable) await send(retryable.query, () => {}, () => {}, retryable.messageId);
  };

  const stop = async () => {
    if (!turn?.streamId || turn.stopping || turn.status !== "streaming") return;
    const { key, streamId } = turn;
    const scope = fence();
    store.update(key, current => ({ ...current, stopping: true }));
    try {
      // The stream then ends with `complete` (finish reason `cancelled`).
      await api.stop(streamId);
    } catch (cause) {
      const failure = report(cause, scope);
      if (failure && recoverStreamBoundary(turn.sessionId, failure)) return;
      store.update(key, current => ({ ...current, stopping: false, failure }));
    }
  };

  const removeSession = async (session: KnowledgeHubChatSession) => {
    const scope = fence();
    try {
      const result = await api.deleteSession(connectionId, session.id);
      if (!scope.accept(result)) return;
      const key = chatTurnKey(serverId, connectionId, session.id);
      const existing = store.get(key);
      if (existing?.streamId && isLiveTurn(existing)) void api.detach(existing.streamId).catch(() => {});
      store.drop(key);
      sessionPager.updateItems(items => items.filter(item => item.id !== session.id));
      if (selectedId === session.id) select(null);
    } catch (cause) {
      const failure = report(cause, scope);
      if (failure) setNotice(failure);
    }
  };

  const history = boundaryFailure ? [] : visibleHistory(currentMessages, turn).filter(message =>
    message.role !== "assistant" || (message.status !== "streaming" && !message.references.some(reference => reference.available === false)));
  const sessionTitle = (session: KnowledgeHubChatSession) =>
    store.get(chatTurnKey(serverId, connectionId, session.id))?.title || session.title || "";

  return {
    sessions, sessionsFailure, sessionsLoading, loadSessions, selectedId, select, messages: boundaryFailure ? null : currentPage, messagesFailure, loadMessages, loadingMessages,
    history, turn: boundaryFailure ? null : turn, live, sending, notice, reconnecting, reconnect, send, retry, retryable, stop, removeSession, sessionTitle,
  };
}
