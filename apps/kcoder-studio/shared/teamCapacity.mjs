import { isTeamCapacityView } from "./generated/contractGuards.team-work.mjs";

const integer = (n, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(n) && n >= 0 && n <= max;
const positive = (n, max) => integer(n, max) && n > 0;
const count = (row) =>
  positive(row.slots, 4) &&
  positive(row.budget, 1000000) &&
  integer(row.active, row.slots) &&
  integer(row.used, row.budget) &&
  row.active <= row.used;
const name = (value) =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  new TextEncoder().encode(value).byteLength <= 128 &&
  !/\p{Cc}/u.test(value) &&
  !value.includes("://");

function honestMeter(m) {
  const { usage, price, estimatedMicros } = m;
  if (!name(m.provider) || !/^[\w][a-zA-Z0-9_./:-]{0,127}$/.test(m.model))
    return false;
  if (
    usage &&
    (!positive(usage.inputTokens, 0xffffffff) ||
      !positive(usage.outputTokens, 0xffffffff))
  )
    return false;
  if (
    price &&
    (!/^[A-Z]{3}$/.test(price.currency) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(price.version) ||
      !positive(price.observedAt, 253402300799) ||
      !positive(price.validUntil) ||
      price.observedAt >= price.validUntil ||
      !integer(price.inputMicrosPerMillion, 1e12) ||
      !integer(price.outputMicrosPerMillion, 1e12))
  )
    return false;
  if (!usage || !price) return estimatedMicros == null;
  const amount =
    (BigInt(price.inputMicrosPerMillion) * BigInt(usage.inputTokens) +
      BigInt(price.outputMicrosPerMillion) * BigInt(usage.outputTokens) +
      999999n) /
    1000000n;
  return amount <= BigInt(Number.MAX_SAFE_INTEGER)
    ? integer(estimatedMicros) && BigInt(estimatedMicros) === amount
    : estimatedMicros == null;
}

export function validTeamCapacity(graph, value) {
  if (
    !isTeamCapacityView(value) ||
    !Array.isArray(graph?.nodes) ||
    !Array.isArray(graph?.attempts) ||
    graph.graphId !== value.graphId ||
    !positive(value.graphRevision) ||
    graph.graphRevision !== value.graphRevision ||
    ![
      "ready",
      "budget",
      "capacity",
      "approval",
      "reconcile",
      "closed",
      "idle",
    ].includes(value.reason) ||
    ![value.account, value.project, value.machine].every(count) ||
    value.account.used < value.project.used ||
    value.machine.used < value.project.used ||
    value.project.active > value.machine.active ||
    value.project.active > value.account.active ||
    value.project.used !== graph.attempts.length ||
    !integer(value.waiting, graph.nodes.length) ||
    value.approvals !== Number(graph.state === "waiting_review") ||
    value.unresolved !==
      graph.attempts.filter((a) => a?.state === "uncertain").length ||
    (value.reason === "approval") !==
      (value.approvals === 1 && value.unresolved === 0) ||
    (value.reason === "reconcile") !== value.unresolved > 0 ||
    (graph.state !== "running" && value.waiting !== 0)
  )
    return false;
  const active = graph.attempts.filter((a) =>
    ["reserved", "starting", "running"].includes(a?.state),
  ).length;
  if (
    value.project.active < active ||
    value.project.active > active + value.unresolved
  )
    return false;
  const roles = new Set(graph.nodes.map((n) => n?.expert?.id ?? null));
  if (
    value.roles.length !== roles.size ||
    !value.roles.every((r) => count(r.usage) && roles.delete(r.role ?? null))
  )
    return false;
  const attempts = new Set(
    graph.attempts
      .filter((a) => !a.execution && (a.state === "verified" ||
        (a.reportFailure && ["failed", "superseded"].includes(a.state))))
      .map((a) => a.attemptId),
  );
  return (
    value.meters.length <= attempts.size &&
    value.meters.every((m) => attempts.delete(m.attemptId) && honestMeter(m))
  );
}
