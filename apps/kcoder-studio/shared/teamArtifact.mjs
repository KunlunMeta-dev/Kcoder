import { isContract } from "./generated/validator.mjs";
import { TEAM_OUTPUT_MAX_BYTES } from "./teamLibrary.mjs";

const id = (s) => typeof s === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(s);
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const digest = (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);

export function validArtifactRequest(p) {
  return (
    isContract("TeamArtifactRead", p) &&
    [p.threadId, p.workId, p.graphId, p.nodeId, p.attemptId].every(id) &&
    positive(p.graphRevision) &&
    positive(p.generation) &&
    (p.expectedSha256 == null || digest(p.expectedSha256))
  );
}

// The graph itself is validated at the transport boundary. The preview is a
// separate envelope and can never be mistaken for the full outputs receipt.
export function validArtifactResponse(p, reply, hash) {
  const graph = reply?.graph;
  const row = reply?.artifact;
  if (
    !validArtifactRequest(p) ||
    !graph ||
    Object.keys(reply).length !== 2 ||
    !isContract("TeamArtifact", row) ||
    graph.threadId !== p.threadId ||
    graph.workId !== p.workId ||
    graph.graphId !== p.graphId ||
    graph.graphRevision !== p.graphRevision ||
    graph.state === "draft" ||
    row.nodeId !== p.nodeId ||
    row.attemptId !== p.attemptId ||
    row.generation !== p.generation ||
    !digest(row.sha256) ||
    (p.expectedSha256 != null && row.sha256 !== p.expectedSha256) ||
    !row.text.trim() ||
    row.text.includes("\0") ||
    (row.review === "approved") !== (graph.state === "completed") ||
    (row.review === "rejected" && graph.state !== "stopped") ||
    (row.review !== "unreviewed" && !graph.resultId) ||
    (row.integrity === "legacy" && (graph.resultId || p.attemptId.startsWith("r1-")))
  ) return false;
  const attempts = graph.attempts.filter((a) => a.nodeId === row.nodeId);
  const latest = attempts.at(-1);
  if (
    latest?.state !== "verified" ||
    latest.attemptId !== row.attemptId ||
    latest.generation !== row.generation ||
    attempts.some((a) => a !== latest && (a.generation >= latest.generation || a.state !== "superseded")) ||
    graph.attempts.some((a) => a !== latest && a.attemptId === row.attemptId)
  ) return false;
  const bytes = new TextEncoder().encode(row.text);
  return bytes.byteLength <= TEAM_OUTPUT_MAX_BYTES && hash(bytes) === row.sha256;
}
