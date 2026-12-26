import { t } from "@/i18n";
import { isRequestBodyTooLarge, rejectedBodySize, type ProviderFailureDetails } from "../../../shared/providerFailure";

export function providerFailureSummary(
  failure: ProviderFailureDetails | undefined,
): string {
  if (failure?.http_status === 503) return t("task.model_service_unavailable");
  if (isRequestBodyTooLarge(failure)) {
    const size = rejectedBodySize(failure);
    return [t("task.failure_payload_too_large"), size].filter(Boolean).join(" · ");
  }
  return t(`task.failure_${failure?.category ?? "unknown"}`);
}
