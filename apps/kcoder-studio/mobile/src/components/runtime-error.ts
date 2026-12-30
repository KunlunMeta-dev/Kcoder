import { t } from "@/i18n";
import { peerTurnFailure } from "../../../shared/peerTurnFailure";
import { isRepeatedToolCallStop } from "../../../shared/failureRecoveryFacts";
export function runtimeErrorSummary(error: string): string {
  if (/FAILED_TURN_PRESENTATION_MISMATCH|Failed-turn continuation requires the original Studio mode and presentation tools/.test(error))
    return t("task.continuation_client_incompatible");
  if (peerTurnFailure({ error })?.kind === "authorization") return t("task.peer_turn_failed");
  if (isRepeatedToolCallStop(error)) return t("task.failure_doom_loop");
  if (
    /\b401\b|unauthori[sz]ed|authentication(?:_error)?|incorrect\s+api[_ -]?key|api[_ -]?key|invalid[_ -]?(?:token|credential)/i.test(
      error,
    )
  ) {
    return t("task.the_provider_rejected_the_request_check_the_api");
  }
  if (
    /billing|not[_ ]billable|no enabled billing rate|额度|余额不足/i.test(error)
  ) {
    return t("task.this_model_has_no_available_quota_or_billing");
  }
  if (/\b403\b|forbidden/i.test(error)) {
    return t("task.the_provider_rejected_the_request_check_the_api");
  }
  if (/\bHTTP\s*503\b|\b503\s+Service Unavailable\b/i.test(error)) return t("task.model_service_unavailable");
  if (error.length > 240)
    return t("task.the_request_failed_the_server_returned_detailed_technical");
  return error;
}
