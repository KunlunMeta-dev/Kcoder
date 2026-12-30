// Structural validation is handled by the generated TeamGraph contract.
// Only one completed observation can be attached to the corresponding attempt.
export function validExecutionObservation(attempt) {
  if (
    attempt?.uncertainty !== undefined &&
    (attempt.state !== "uncertain" ||
      ![
        "deadline",
        "stream_interrupted",
        "provider_error",
        "invalid_output",
        "host_interrupted",
        "cancelled",
        "cleanup_unconfirmed",
        "unknown",
      ].includes(attempt.uncertainty))
  )
    return false;
  if (
    attempt?.reportFailure !== undefined &&
    (!["failed", "superseded"].includes(attempt.state) || !attempt.reportFailure)
  ) return false;
  const execution = attempt?.execution;
  if (execution === undefined) return true;
  if (!execution || attempt.state !== "verified") return false;
  const { model, sequence, sourceDigest, usage, adapter } = execution;
  return (
    typeof model === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model) &&
    typeof sourceDigest === "string" &&
    /^[0-9a-f]{64}$/i.test(sourceDigest) &&
    Number.isSafeInteger(sequence) &&
    ((adapter === "claude" && sequence === 1) ||
      (adapter === "codex" && sequence >= 4 && sequence <= 4096)) &&
    (usage === undefined ||
      (usage !== null &&
        Number.isSafeInteger(usage.inputTokens) &&
        usage.inputTokens >= 0 &&
        Number.isSafeInteger(usage.outputTokens) &&
        usage.outputTokens > 0))
  );
}

import { isTeamExecutorView } from "./generated/contractGuards.team-work.mjs";

const publicLabel = (value) =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  value.length <= 256 &&
  !value.includes("://") &&
  !/\p{Cc}/u.test(value);

export function validExecutorPreview(graph, view) {
  if (
    !isTeamExecutorView(view) ||
    !Array.isArray(graph?.nodes) ||
    view.graphId !== graph.graphId ||
    view.graphRevision !== graph.graphRevision ||
    !Number.isSafeInteger(view.graphRevision) ||
    view.graphRevision < 1 ||
    !["native", "codex", "claude", "other"].includes(view.program) ||
    !/^[a-z][a-z0-9_]{0,31}$/.test(view.platform) ||
    view.sessionResume !== false ||
    view.tools !== false
  )
    return false;
  if (view.status !== "configured")
    return (
      [
        "unsupported",
        "source_unavailable",
        "incomplete",
        "isolation_missing",
        "independent_required",
        "unauthorized",
      ].includes(view.status) &&
      view.models.length === 0 &&
      view.token == null
    );
  return (
    view.program !== "other" &&
    typeof view.token === "string" &&
    /^[0-9a-f]{64}$/.test(view.token) &&
    view.models.length === graph.nodes.length &&
    view.models.length > 0 &&
    view.models.length <= 32 &&
    view.models.every(
      (n, i) =>
        n.nodeId === graph.nodes[i]?.nodeId &&
        publicLabel(n.provider) &&
        publicLabel(n.model),
    )
  );
}
