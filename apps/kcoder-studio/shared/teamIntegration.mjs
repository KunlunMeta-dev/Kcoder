import {
  isTeamIntegrationCandidate,
  isTeamIntegrationPreview,
  isTeamIntegrationRun,
  isTeamIntegrationRetain,
  isTeamIntegrationRetention,
  isTeamIntegrationApprove,
  isTeamIntegrationFeedback,
} from "./generated/contractGuards.team-integration.mjs";
import { isTeamRead } from "./generated/contractGuards.team-work.mjs";

const id = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const hex = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const sha = (value) =>
  typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const byteLength = (s) => new TextEncoder().encode(s).byteLength;
const label = (value) =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  value.length <= 1024 &&
  !/\p{Cc}/u.test(value);
const path = (value) =>
  label(value) &&
  byteLength(value) <= 512 &&
  !value.startsWith("-") &&
  !value.includes("\\") &&
  value
    .split("/")
    .every((s) => !["", ".", "..", ".git"].includes(s.toLowerCase()));
const branch = (s) =>
  path(s) &&
  !s.startsWith("refs/") &&
  s !== "HEAD" &&
  !s.includes("..") &&
  !s.includes("@{") &&
  !/\s/u.test(s);
const comment = (s) => label(s) && byteLength(s) <= 1024;
const sameSource = (a, b) =>
  a.nodeId === b.nodeId &&
  a.attemptId === b.attemptId &&
  a.worktreeId === b.worktreeId;
const pair = (rows) =>
  rows.length === 2 &&
  ["nodeId", "attemptId", "worktreeId"].every(
    (k) => rows[0][k] !== rows[1][k] && rows.every((row) => id(row[k])),
  ) &&
  rows.every((row) => row.worktreeId !== "workspace");

export function validIntegrationRequest(method, p) {
  if (![p?.threadId, p?.workId, p?.graphId].every(id)) return false;
  if (method === "team/integration/read") return isTeamRead(p);
  if (!positive(p.graphRevision)) return false;
  if (method === "team/integration/preview")
    return isTeamIntegrationPreview(p) && pair(p.sources);
  if (!hex(p.candidateId) || !id(p.requestId)) return false;
  if (method === "team/integration/check")
    return isTeamIntegrationRun(p) && pair(p.sources);
  if (!id(p.checkRequestId)) return false;
  if (method === "team/integration/retain")
    return isTeamIntegrationRetain(p) && id(p.approvalId) && hex(p.token);
  if (method === "team/integration/accept") return isTeamIntegrationApprove(p);
  return (
    method === "team/integration/feedback" &&
    isTeamIntegrationFeedback(p) &&
    id(p.attemptId) &&
    path(p.path) &&
    positive(p.line) &&
    comment(p.text)
  );
}

function checksMatch(c) {
  const expected = [...c.parts.map((p) => p.commit), c.tree];
  return (
    c.checks.length === 3 &&
    c.checks.every((r, i) => {
      if (
        r.events !== undefined &&
        (!Array.isArray(r.events) ||
          r.events.length !== Math.min(r.matched, 32) ||
          !r.events.every(
            (e) =>
              positive(e.line) &&
              e.line <= 0xffffffff &&
              (e.kind === "test:pass" || (!r.passed && e.kind === "test:fail")),
          ))
      )
        return false;
      if (
        (r.failedLines !== undefined &&
          (!Array.isArray(r.failedLines) ||
            r.failedLines.length > 32 ||
            r.failedLines.some((n) => !positive(n) || n > 0xffffffff) ||
            new Set(r.failedLines).size !== r.failedLines.length ||
            (r.failedLines.length > 0 &&
              (r.passed ||
                !positive(r.failures) ||
                r.failedLines.length > r.failures)))) ||
        r.revision !== expected[i] ||
        !hex(r.outputSha256) ||
        !hex(r.diagnosticSha256) ||
        !Number.isSafeInteger(r.matched) ||
        r.matched < 0 ||
        [r.failures, r.skipped, r.todo, r.cancelled].some(
          (n) => n != null && (!Number.isSafeInteger(n) || n < 0),
        )
      )
        return false;
      if (!r.passed)
        return [
          "no_tests",
          "incomplete_tests",
          "process_failed",
          "invalid_evidence",
        ].includes(r.reason);
      return (
        r.reason === "passed" &&
        r.exitCode === 0 &&
        positive(r.matched) &&
        [r.failures, r.skipped, r.todo, r.cancelled].every((n) => n === 0)
      );
    })
  );
}

export function validCandidate(graph, c, preview = false) {
  if (
    !isTeamIntegrationCandidate(c) ||
    !Array.isArray(graph?.attempts) ||
    !Array.isArray(graph?.nodes) ||
    !hex(c.id) ||
    c.graphId !== graph.graphId ||
    c.resultId !== graph.resultId ||
    !hex(c.resultId) ||
    !sha(c.baseCommit) ||
    !sha(c.tree) ||
    !branch(c.base) ||
    !path(c.test) ||
    !/[.]test[.](?:c|m)?js$/.test(c.test) ||
    c.parts.length !== 2 ||
    !pair(c.parts.map((p) => p.source)) ||
    c.parts[0].branch === c.parts[1].branch ||
    c.notes.length > 16 ||
    c.conflicts.length > 50 ||
    !c.conflicts.every(path)
  )
    return false;
  if (
    !c.parts.every((p) => {
      const rows = graph.attempts.filter((a) => a?.nodeId === p.source.nodeId);
      const a = rows.find((r) => r.attemptId === p.source.attemptId);
      return (
        a?.state === "verified" &&
        rows.every((r) => r === a || r.generation < a.generation) &&
        graph.nodes.some((n) => n?.nodeId === p.source.nodeId) &&
        branch(p.branch) &&
        p.branch !== c.base &&
        sha(p.commit) &&
        p.ranges.length <= 64 &&
        p.ranges.every(
          (r) =>
            path(r.path) &&
            positive(r.line) &&
            positive(r.count) &&
            r.line + r.count <= 0xffffffff,
        )
      );
    })
  )
    return false;
  if (
    !c.notes.every(
      (n) =>
        id(n.requestId) &&
        comment(n.text) &&
        positive(n.line) &&
        c.parts.some(
          (p) =>
            p.source.attemptId === n.attemptId &&
            p.ranges.some(
              (r) =>
                r.path === n.path &&
                n.line >= r.line &&
                n.line - r.line < r.count,
            ),
        ),
    )
  )
    return false;
  if (c.conflicts.length && c.state !== "conflict") return false;
  if (preview)
    return (
      ["preview", "conflict"].includes(c.state) &&
      c.requestId == null &&
      c.approvalId == null &&
      !c.notes.length &&
      !c.checks.length
    );
  if (!id(c.requestId) || (c.approvalId != null) !== (c.state === "accepted"))
    return false;
  if (["checking", "conflict", "unknown"].includes(c.state))
    return !c.notes.length && !c.checks.length;
  if (c.state === "stale")
    return !c.notes.length && (!c.checks.length || checksMatch(c));
  if (!checksMatch(c)) return false;
  if (c.state === "failed") return c.checks.some((r) => !r.passed);
  if (
    c.state === "accepted" &&
    (!id(c.approvalId) || graph.state !== "completed" || c.notes.length)
  )
    return false;
  return (
    (c.state === "verified" || c.state === "accepted") &&
    c.checks.every((r) => r.passed)
  );
}

function validRetention(value, candidate, graph) {
  if (
    !isTeamIntegrationRetention(value) ||
    !candidate ||
    candidate.state !== "accepted" ||
    graph.state !== "completed" ||
    candidate.id !== value.candidateId ||
    graph.threadId !== value.threadId ||
    !id(value.worktreeId) ||
    value.worktreeId === "workspace" ||
    !hex(value.token) ||
    !branch(value.base) ||
    value.base === value.branch ||
    value.branch !== candidate.base ||
    !value.branch.startsWith("kcoder/integration/") ||
    candidate.parts.some(
      (p) =>
        p.source.worktreeId === value.worktreeId ||
        p.branch === value.base ||
        p.commit === value.commit,
    )
  )
    return false;
  if (value.state === "ready")
    return value.commit == null && value.requestId == null;
  return (
    ["stored", "unknown", "stale"].includes(value.state) &&
    id(value.requestId) &&
    sha(value.commit) &&
    value.commit.length === candidate.tree.length &&
    ![candidate.tree, candidate.baseCommit].includes(value.commit)
  );
}

export function validIntegrationResponse(method, p, r) {
  if (
    !validIntegrationRequest(method, p) ||
    !r?.graph ||
    r.graph.graphId !== p.graphId ||
    r.graph.threadId !== p.threadId ||
    r.graph.workId !== p.workId
  )
    return false;
  const allowed =
    method === "team/integration/read"
      ? ["history", "worktrees"]
      : ["candidate"];
  if (
    !Object.keys(r).every((k) =>
      ["graph", "operation", "retention", ...allowed].includes(k),
    )
  )
    return false;
  if (method === "team/integration/read") {
    return (
      Array.isArray(r.history) &&
      r.history.length <= 12 &&
      r.history.every(
        (c, i) =>
          validCandidate(r.graph, c) &&
          (i + 1 === r.history.length ||
            !["accepted", "checking"].includes(c.state)),
      ) &&
      (!Object.hasOwn(r, "retention") ||
        validRetention(r.retention, r.history.at(-1), r.graph)) &&
      (!r.history.length ||
        (["waiting_review", "completed", "stopped"].includes(r.graph.state) &&
          (r.graph.state === "completed") ===
            (r.history.at(-1).state === "accepted"))) &&
      new Set(r.history.map((c) => c.id)).size === r.history.length &&
      new Set(r.history.map((c) => c.requestId)).size === r.history.length &&
      new Set(r.history.flatMap((c) => c.notes.map((n) => n.requestId)))
        .size === r.history.reduce((count, c) => count + c.notes.length, 0) &&
      Array.isArray(r.worktrees) &&
      r.worktrees.length <= 63 &&
      r.worktrees.every(
        (w) =>
          w &&
          Object.keys(w).length === 2 &&
          id(w.worktreeId) &&
          w.worktreeId !== "workspace" &&
          label(w.label),
      ) &&
      new Set(r.worktrees.map((w) => w.worktreeId)).size === r.worktrees.length
    );
  }
  const preview = method === "team/integration/preview";
  const c = r.candidate;
  if (!validCandidate(r.graph, c, preview)) return false;
  if (
    Object.hasOwn(r, "retention") &&
    (![
      "team/integration/retain",
      "team/integration/accept",
      "team/integration/check",
    ].includes(method) ||
      !validRetention(r.retention, c, r.graph))
  )
    return false;
  if (
    p.sources &&
    !c.parts.every((part, i) => sameSource(part.source, p.sources[i]))
  )
    return false;
  if (preview) return p.graphRevision === r.graph.graphRevision;
  if (
    c.id !== p.candidateId ||
    r.operation?.method !== method ||
    r.operation.requestId !== p.requestId
  )
    return false;
  if (method === "team/integration/check") return c.requestId === p.requestId;
  if (c.requestId !== p.checkRequestId) return false;
  if (method === "team/integration/retain")
    return (
      c.approvalId === p.approvalId &&
      r.retention?.requestId === p.requestId &&
      r.retention.token === p.token
    );
  if (method === "team/integration/accept")
    return c.state === "accepted" && c.approvalId === p.requestId;
  return c.notes.some(
    (n) =>
      n.requestId === p.requestId &&
      n.attemptId === p.attemptId &&
      n.line === p.line &&
      n.path === p.path &&
      n.text === p.text,
  );
}
