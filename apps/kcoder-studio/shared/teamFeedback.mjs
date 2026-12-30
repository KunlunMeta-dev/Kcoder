import {
  isTeamRead,
  isTeamFeedbackAssign,
  isTeamFeedbackReview,
  isTeamFeedbackView,
} from "./generated/contractGuards.team-work.mjs";

const id = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const code = (value) =>
  id(value) &&
  value.length <= 48 &&
  !/\d{7}/.test(value) &&
  !Object.hasOwn(Object.prototype, value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const digest = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const signature = (value) =>
  typeof value === "string" && /^[a-f0-9]{128}$/.test(value);
const commit = (value) =>
  typeof value === "string" &&
  /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) &&
  !/^0+$/.test(value);
const verdict = (v) =>
  id(v.requestId) &&
  digest(v.resultId) &&
  commit(v.head) &&
  signature(v.signature) &&
  ["approve", "return"].includes(v.decision);

export function feedbackSourcePath(path) {
  return (
    typeof path === "string" &&
    path.length <= 256 &&
    path
      .split("/")
      .every((part) => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/.test(part)) &&
    /\.(?:js|jsx|ts|tsx|mjs|cjs|py|rs|go|java|c|cc|cpp|h|hpp|swift|kt|cs|rb|php|vue|svelte|css|html|sql)$/.test(
      path,
    )
  );
}
const spec = (s) =>
  code(s.issue) &&
  s.sources.length >= 1 &&
  s.sources.length <= 100 &&
  s.sources.every((v, i) => code(v) && (i === 0 || v > s.sources[i - 1])) &&
  digest(s.sourceDigest) &&
  ["P0", "P1", "P2", "P3"].includes(s.grade) &&
  id(s.implement) &&
  id(s.review) &&
  s.implement !== s.review &&
  positive(s.line) &&
  s.line <= 262144 &&
  feedbackSourcePath(s.path) &&
  digest(s.fileDigest);

export function validFeedbackRequest(method, p) {
  if (!id(p?.threadId) || !id(p.workId) || !id(p.graphId)) return false;
  if (method === "team/feedback/read") return isTeamRead(p);
  if (!positive(p.graphRevision)) return false;
  if (method === "team/feedback/assign")
    return (
      isTeamFeedbackAssign(p) &&
      /^feedback-[a-f0-9]{64}$/.test(p.requestId) &&
      spec(p.spec)
    );
  return (
    method === "team/feedback/review" && isTeamFeedbackReview(p) && verdict(p)
  );
}

function equal(a, b) {
  if (a === b) return true;
  return (
    !!a &&
    !!b &&
    typeof a === "object" &&
    typeof b === "object" &&
    Array.isArray(a) === Array.isArray(b) &&
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every((k) => Object.hasOwn(b, k) && equal(a[k], b[k]))
  );
}

function challenge(g, v) {
  if (!v.current || g.state !== "waiting_review") return v.challenge == null;
  if (
    !digest(g.resultId) ||
    typeof v.challenge !== "string" ||
    v.challenge.length > 16384 ||
    /[\r\n]/.test(v.challenge)
  )
    return false;
  const attempts = [];
  for (const n of g.nodes) {
    const a = g.attempts.findLast((a) => a.nodeId === n.nodeId);
    if (a?.state !== "verified" || !id(a.attemptId) || !id(n.workId))
      return false;
    attempts.push([n.nodeId, n.workId, a.attemptId]);
  }
  try {
    const parsed = JSON.parse(v.challenge);
    return (
      digest(parsed.scope) &&
      JSON.stringify(parsed) === v.challenge &&
      equal(parsed, {
        protocol: "kcoder.feedback.review.v1",
        scope: parsed.scope,
        graphId: g.graphId,
        graphRevision: g.graphRevision,
        resultId: g.resultId,
        assignment: v.record.assignment,
        head: v.head,
        attempts,
      })
    );
  } catch {
    return false;
  }
}

export function validFeedbackResponse(method, p, g, v) {
  if (
    !validFeedbackRequest(method, p) ||
    !g ||
    p.threadId !== g.threadId ||
    p.workId !== g.workId ||
    !id(g.graphId) ||
    !positive(g.graphRevision) ||
    g.nodes.length !== 2 ||
    g.nodes[0].nodeId !== "implement" ||
    g.nodes[0].dependsOn.length !== 0 ||
    g.nodes[1].nodeId !== "review" ||
    g.nodes[1].dependsOn.length !== 1 ||
    g.nodes[1].dependsOn[0] !== "implement" ||
    g.nodes[0].sourceThreadId === g.nodes[1].sourceThreadId ||
    g.nodes[0].workId === g.nodes[1].workId
  )
    return false;
  if (method === "team/feedback/assign")
    return v == null && g.graphId !== p.graphId && matchesAssignment(g, p.spec);
  if (p.graphId !== g.graphId) return false;
  if (method === "team/feedback/review")
    return (
      v == null &&
      g.graphRevision > p.graphRevision &&
      g.resultId === p.resultId &&
      g.state === (p.decision === "approve" ? "completed" : "stopped")
    );
  if (
    !isTeamFeedbackView(v) ||
    v.graphId !== g.graphId ||
    v.graphRevision !== g.graphRevision ||
    (v.head != null && !commit(v.head)) ||
    (v.current && !commit(v.head))
  )
    return false;
  const { assignment: a, receipt: r } = v.record;
  if (
    !id(a.parentId) ||
    a.parentId === g.graphId ||
    !positive(a.parentRevision) ||
    !commit(a.base) ||
    !id(a.reviewer) ||
    !digest(a.reviewerKey) ||
    /^0+$/.test(a.reviewerKey) ||
    !spec(a.spec) ||
    !matchesAssignment(g, a.spec)
  )
    return false;
  if (
    r
      ? !verdict(r) ||
        !positive(r.revision) ||
        r.revision >= g.graphRevision ||
        r.resultId !== g.resultId ||
        (r.decision === "approve" ? "completed" : "stopped") !== g.state ||
        (v.current && v.head !== r.head)
      : g.state === "completed"
  )
    return false;
  return challenge(g, v);
}
function matchesAssignment(graph, s) {
  const priority =
    s.grade === "P3" ? "low" : s.grade === "P2" ? "normal" : "high";
  return (
    graph.title ===
      "[" +
        s.grade +
        "][" +
        s.issue +
        "] " +
        s.sources.join(", ").slice(0, 360) &&
    graph.nodes.every((node) => node.priority === priority)
  );
}
