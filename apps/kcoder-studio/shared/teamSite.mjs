import { isTeamSiteView } from "./generated/contractGuards.team-work.mjs";

const id = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const digest = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const commit = (value) =>
  typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const label = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 1024 &&
  !/\p{Cc}/u.test(value);
const same = (a, b) =>
  ["graphId", "graphRevision", "attemptId", "nodeId", "worktreeId"].every(
    (key) => a[key] === b[key],
  );

export function validSiteRequest(p, change) {
  return (
    [
      p?.threadId,
      p?.workId,
      p?.graphId,
      p?.nodeId,
      p?.attemptId,
      p?.worktreeId,
    ].every(id) &&
    Number.isSafeInteger(p.graphRevision) &&
    p.graphRevision > 0 &&
    (!change || (id(p.requestId) && digest(p.expectedToken)))
  );
}

export function validSiteResponse(p, graph, view) {
  if (
    !Array.isArray(graph?.attempts) ||
    graph.attempts.some((a) => !a) ||
    !validSiteRequest(p, false) ||
    !isTeamSiteView(view) ||
    !same(p, view) ||
    graph.graphRevision !== p.graphRevision ||
    graph.graphId !== p.graphId ||
    !label(view.branch) ||
    !commit(view.head) ||
    (view.baseCommit != null && !commit(view.baseCommit)) ||
    !digest(view.token) ||
    view.files.length > 40 ||
    !view.files.every(label) ||
    view.diff.length > 73728 ||
    /\p{Cc}/u.test(view.diff.replace(/[\n\t]/g, "")) ||
    view.options.length > 64 ||
    view.history.length > 96
  )
    return false;
  const options = new Set(view.options.map((o) => o.worktreeId));
  if (
    !options.has(p.worktreeId) ||
    options.size !== view.options.length ||
    !view.options.every((o) => id(o.worktreeId) && label(o.label))
  )
    return false;
  const selected = graph.attempts.filter((a) => a.nodeId === p.nodeId);
  const attempt = selected.find((a) => a.attemptId === p.attemptId);
  if (
    !attempt ||
    !["verified", "failed"].includes(attempt.state) ||
    selected.some((a) => a !== attempt && a.generation >= attempt.generation)
  )
    return false;
  return view.history.every(
    (row, i) =>
      id(row.requestId) &&
      id(row.worktreeId) &&
      graph.attempts.some(
        (a) => a.nodeId === row.nodeId && a.attemptId === row.attemptId,
      ) &&
      (row.changed != null ||
        (i === view.history.length - 1 &&
          ["paused", "stopped"].includes(graph.state))),
  );
}

export function validTerminalClaim(p, result) {
  const { graph, operation, session_id: session, testPort } = result ?? {};
  return (
    validSiteRequest(p, true) &&
    id(session) &&
    session.startsWith("terminal-") &&
    Number.isSafeInteger(testPort) &&
    testPort >= 1024 &&
    testPort <= 65535 &&
    graph?.state === "paused" &&
    graph.graphRevision === p.graphRevision + 1 &&
    graph.graphId === p.graphId &&
    graph.threadId === p.threadId &&
    graph.workId === p.workId &&
    Array.isArray(graph.attempts) &&
    graph.attempts.some(
      (a) =>
        a?.attemptId === p.attemptId &&
        a.nodeId === p.nodeId &&
        ["verified", "failed"].includes(a.state) &&
        graph.attempts.every(
          (b) =>
            b === a || b?.nodeId !== a.nodeId || b.generation < a.generation,
        ),
    ) &&
    operation?.requestId === p.requestId &&
    operation.method === "team/site/take" &&
    operation.graphId === p.graphId &&
    operation.state === "accepted"
  );
}
