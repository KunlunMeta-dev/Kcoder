import type { TaskSnapshot } from "./types";

/** An authoritative offer is actionable only while its original session is writable and idle. */
export function interruptedTurnRecoveryForDraft(snapshot: TaskSnapshot) {
  if (!snapshot.connected || snapshot.historyReadOnly || snapshot.archivedAt ||
    snapshot.configurationReady === false || snapshot.running || snapshot.activeTurnId ||
    snapshot.interaction || snapshot.sendAcceptanceUnknown || snapshot.acceptanceChecking ||
    snapshot.continuationUnknown || snapshot.continuationPending || snapshot.transcriptActionPending) {
    return undefined;
  }
  return snapshot.interruptedTurnRecoveryV1;
}
