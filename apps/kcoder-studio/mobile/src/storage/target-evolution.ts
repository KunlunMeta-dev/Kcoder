import type { SettingsTargetCapabilities } from "@/runtime/settings-target";
import type { TargetSettingsRequest } from "@/storage/target-extensions";
import { isEvolutionStatusResult } from "../../../shared/generated/contractGuards.mjs";
import type {
  EvolutionStatusResult,
  EvolutionTargetTypeStatus,
} from "../../../shared/generated/contracts";

export const SELF_EVOLUTION_CAPABILITY = "selfEvolutionV1";

/** Generated `evolution/status` result; Mobile reads it without editing anything. */
export type TargetEvolutionStatus = Pick<
  EvolutionStatusResult,
  "enabled" | "mode" | "disabledReason" | "diagnostics"
> & { targets: EvolutionTargetTypeStatus[] };

/** Mobile is read-only: it shows the status only when the target negotiated the capability. */
export function supportsTargetEvolution(capabilities: SettingsTargetCapabilities): boolean {
  return capabilities.appServer?.experimental?.[SELF_EVOLUTION_CAPABILITY] === true;
}

export async function readTargetEvolutionStatus(
  request: TargetSettingsRequest,
): Promise<TargetEvolutionStatus> {
  const result = await request<unknown>("evolution/status", {});
  if (!isEvolutionStatusResult(result)) {
    throw new Error("The target returned an invalid self-evolution status");
  }
  const status = result as EvolutionStatusResult;
  return {
    enabled: status.enabled,
    mode: status.mode,
    disabledReason: status.disabledReason ?? null,
    diagnostics: status.diagnostics,
    targets: status.targets,
  };
}

export function evolutionStatusTotals(status: TargetEvolutionStatus) {
  return status.targets.reduce(
    (total, item) => ({
      learnedItems: total.learnedItems + (Number(item.learnedItems) || 0),
      pendingProposals: total.pendingProposals + (Number(item.pendingProposals) || 0),
    }),
    { learnedItems: 0, pendingProposals: 0 },
  );
}
