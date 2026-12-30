import { t } from "@/i18n";
import { knowledgeHubFailureMessage, knowledgeHubReadDenied, type KnowledgeHubFailure } from "../../../../shared/knowledgeHubLogic";

/** Mobile keys are lowercase snake case; shared failure classes and reasons are camelCase. */
function mobileKey(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

/** Translate a key of the Knowledge Hub namespace. */
export function kt(key: string, params?: Record<string, string | number>): string {
  return t(`knowledge_hub.${mobileKey(key)}`, params);
}

/** The one localized line for a failure; network failures name the runtime target. */
export function failureText(failure: KnowledgeHubFailure, target?: string): string {
  if (failure.error?.reason === "chat_model_mismatch") return kt("chat.model_mismatch");
  if (isKnowledgeHubReplayUnavailable(failure.error)) return kt("chat.replay_unavailable");
  const { key, params } = knowledgeHubFailureMessage(failure, { target });
  return kt(key, params);
}

export function isKnowledgeHubReplayUnavailable(error: KnowledgeHubFailure["error"]): boolean {
  return error?.code === "conflict" && error.reason === "replay_unavailable";
}

export const isKnowledgeHubAccessLost = knowledgeHubReadDenied;

export function retrievalNoticeKeys(diagnostics?: {
  rerankOutcome?: string | null;
  vectorSkipped?: boolean | null;
  keywordSkipped?: boolean | null;
} | null): string[] {
  if (!diagnostics) return [];
  const keys: string[] = [];
  if (diagnostics.vectorSkipped) keys.push("retrieval.vector_skipped");
  if (diagnostics.keywordSkipped) keys.push("retrieval.keyword_skipped");
  if (diagnostics.rerankOutcome === "no_model") keys.push("retrieval.rerank_no_model");
  if (diagnostics.rerankOutcome === "model_error") keys.push("retrieval.rerank_model_error");
  return keys;
}

export function documentWarningKeys(warnings?: readonly { code: string }[]): string[] {
  return [...new Set((warnings ?? []).map(({ code }) => `documents.warnings.${
    code === "image_processing_failed" || code === "image_limit_reached" ? code : "other"
  }`))];
}
