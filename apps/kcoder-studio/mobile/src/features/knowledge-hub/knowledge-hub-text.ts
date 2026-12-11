import { t } from "@/i18n";
import { knowledgeHubFailureMessage, type KnowledgeHubFailure } from "../../../../shared/knowledgeHubLogic";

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
  const { key, params } = knowledgeHubFailureMessage(failure, { target });
  return kt(key, params);
}
