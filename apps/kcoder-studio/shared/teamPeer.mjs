import {
  isTeamPeerRequest,
  isTeamPeerView,
} from "./generated/contractGuards.team-work.mjs";

const digest = (s) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const id = (s) => typeof s === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(s);
const number = (v, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(v) && v >= min && v <= max;
const actions = [
  "prepare",
  "run",
  "pause",
  "resume",
  "stop",
  "retry",
  "reconcile",
];

export function validPeerRequest(p) {
  return (
    isTeamPeerRequest(p) &&
    [p.threadId, p.workId, p.graphId, p.requestId].every(id) &&
    number(p.graphRevision, 1) &&
    (p.action === "inspect"
      ? !Object.hasOwn(p, "ticket")
      : actions.includes(p.action) && digest(p.ticket))
  );
}

export function validPeerView(p, v) {
  if (
    !validPeerRequest(p) ||
    !isTeamPeerView(v) ||
    v.graphId !== p.graphId ||
    v.graphRevision !== p.graphRevision ||
    v.requestId !== p.requestId ||
    ![v.workerId, v.targetId].every(id) ||
    ![v.artifact, v.assignmentId].every(digest) ||
    v.platform !== "linux" ||
    !number(v.epoch, 1) ||
    !number(v.generation, 1, 3) ||
    !number(v.controlEpoch, 0, 1000000) ||
    !number(v.units, 1, 160) ||
    !number(v.available, 0, 1000000) ||
    !["ready", "changed", "offline"].includes(v.connection) ||
    ![
      "unreserved",
      "reserved",
      "claimed",
      "permitted",
      "reported",
      "stopping",
      "released",
    ].includes(v.state) ||
    ![
      "ready",
      "paused",
      "manual",
      "stop_pending",
      "observe",
      "check_result",
      "retry_allowed",
      "settled",
      "historical",
    ].includes(v.recovery) ||
    (v.targetState != null &&
      ![
        "absent",
        "claimed",
        "armed",
        "completed",
        "reported",
        "stopped",
      ].includes(v.targetState)) ||
    v.actions.length > 7 ||
    new Set(v.actions).size !== v.actions.length ||
    !v.actions.every((a) => actions.includes(a)) ||
    (v.actions.length ? !digest(v.ticket) : v.ticket != null)
  )
    return false;
  if (
    v.connection === "offline"
      ? v.availableSlots != null || v.expiresAt != null
      : !number(v.availableSlots, 0, 1) || !number(v.expiresAt, 1, 253402300799)
  )
    return false;
  if (v.starts == null ? v.connection !== "offline" : !number(v.starts, 0, 1))
    return false;
  if (
    v.state === "unreserved"
      ? v.registration != null
      : !number(v.registration, 1)
  )
    return false;
  if (
    v.connection !== "ready" &&
    v.actions.some((a) => ["run", "prepare", "retry", "resume"].includes(a))
  )
    return false;
  if (v.paused && v.actions.some((a) => !["resume", "stop"].includes(a)))
    return false;
  if (v.state !== "released")
    return (
      v.order.length === 0 &&
      v.receipt == null &&
      v.actual == null &&
      !["settled", "retry_allowed"].includes(v.recovery) &&
      !v.actions.includes("retry")
    );
  if (v.recovery === "manual")
    return (
      !v.actions.length &&
      !v.order.length &&
      v.actual == null &&
      v.receipt == null
    );
  if (
    !digest(v.receipt) ||
    v.paused ||
    !number(v.starts, 0, 1) ||
    v.actual !== (v.starts ? v.units : 0)
  )
    return false;
  if (v.starts === 0)
    return (
      v.recovery === "retry_allowed" &&
      !v.order.length &&
      v.actions.every((a) => a === "retry")
    );
  return (
    v.recovery === "settled" &&
    !v.actions.length &&
    v.order.length <= 32 &&
    new Set(v.order).size === v.order.length &&
    v.order.every((n) => number(n, 0, v.order.length - 1))
  );
}
