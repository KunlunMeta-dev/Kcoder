import {
  isTeamLibraryRead,
  isTeamLibrarySave,
  isTeamLibraryPage,
} from "./generated/contractGuards.team-work.mjs";

// Review, published knowledge, and an exact evidence lookup share the original
// report text. Search excerpts and metadata have their own smaller limits.
export const TEAM_OUTPUT_MAX_BYTES = 64 * 1024;

const id = (s) => typeof s === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(s);
const token = (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const size = (s) => new TextEncoder().encode(s).byteLength;
const text = (s, max) =>
  typeof s === "string" &&
  !/\p{Cc}/u.test(s) &&
  s.trim() === s &&
  s.length > 0 &&
  size(s) <= max;
const spec = (v) =>
  text(v.topic, 192) && text(v.version, 64) && positive(v.days) && v.days <= 30;

export function validLibraryRequest(method, p) {
  if (
    ![p?.graphId, p?.threadId, p?.workId].every(id) ||
    !positive(p?.graphRevision)
  )
    return false;
  if (method === "team/library/save")
    return (
      isTeamLibrarySave(p) &&
      spec(p.spec) &&
      token(p.resultId) &&
      [p.nodeId, p.attemptId, p.requestId].every(id)
    );
  if (method === "team/library/read")
    return (
      isTeamLibraryRead(p) &&
      size(p.query) <= 256 &&
      !/\p{Cc}/u.test(p.query) &&
      (p.evidenceId == null || (p.query === "" && token(p.evidenceId)))
    );
  return false;
}

export function validLibraryResponse(
  p,
  graph,
  page,
  now = Math.floor(Date.now() / 1000),
) {
  if (
    !validLibraryRequest("team/library/read", p) ||
    !isTeamLibraryPage(page) ||
    graph?.graphId !== p.graphId ||
    graph.graphRevision !== p.graphRevision ||
    graph.threadId !== p.threadId ||
    graph.workId !== p.workId ||
    page.graphId !== p.graphId ||
    page.graphRevision !== p.graphRevision ||
    page.audience !== p.audience ||
    (page.evidenceId ?? null) !== (p.evidenceId ?? null) ||
    page.hits.length > (p.evidenceId ? 1 : 32) ||
    (page.partial && (page.hits.length !== 32 || p.evidenceId != null))
  )
    return false;
  const keys = new Set(),
    sources = new Set();
  return page.hits.every(({ text: body, citation: c }) => {
    if (
      !token(c.id) ||
      !token(c.resultId) ||
      !positive(c.sourceRevision) ||
      !spec(c.spec) ||
      c.spec.audience !== p.audience ||
      ![c.threadId, c.workId, c.graphId, c.attemptId, c.nodeId, c.author].every(
        id,
      ) ||
      !positive(c.grantedAt) ||
      !positive(c.expiresAt) ||
      c.grantedAt > now ||
      c.expiresAt <= now ||
      c.expiresAt - c.grantedAt !== c.spec.days * 86400 ||
      keys.has(c.id) ||
      !body.trim() ||
      body.includes("\0") ||
      (p.evidenceId
        ? c.id !== p.evidenceId || size(body) > TEAM_OUTPUT_MAX_BYTES
        : [...body].length > 160)
    )
      return false;
    const binding = JSON.stringify([c.graphId, c.nodeId]);
    if (sources.has(binding)) return false;
    sources.add(binding);
    keys.add(c.id);
    if (
      p.audience !== "team" &&
      (c.threadId !== p.threadId || c.workId !== p.workId)
    )
      return false;
    if (c.graphId !== p.graphId) return p.audience !== "personal";
    const attempt = graph.attempts.filter((a) => a.nodeId === c.nodeId).at(-1);
    return (
      c.threadId === p.threadId &&
      c.workId === p.workId &&
      graph.state === "completed" &&
      c.sourceRevision === graph.graphRevision &&
      graph.resultId === c.resultId &&
      attempt?.state === "verified" &&
      c.attemptId === attempt.attemptId
    );
  });
}
