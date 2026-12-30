import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import type { TeamArtifactRead } from "../../../../shared/generated/contracts";
import { validArtifactRequest, validArtifactResponse } from "../../../../shared/teamArtifact.mjs";
import { isTeamGraph } from "../../../../shared/generated/contractGuards.mjs";
import type { TaskRuntime } from "./core";
import { captureTaskOwner } from "./task-owner";

export type ProjectRef = { threadId: string; workId: string; graphId: string };
export type ReviewRef = ProjectRef & { graphRevision: number; resultId: string };
export type ProjectSummary = {
  title: string;
  state: string;
  nodes: number;
  attempts: number;
  review?: ReviewRef;
  artifacts?: { title: string; address: TeamArtifactRead }[];
};

export function supportsTeamReview(task: TaskRuntime) {
  return (
    supportsTeamRead(task) &&
    task.reconnectContext?.profile.authMode === "device" &&
    task.client?.supportsExperimental?.("teamWorkReviewV1") === true &&
    task.client.supportsExperimental("teamDeviceReviewV1")
  );
}

export function supportsTeamRead(task: TaskRuntime): boolean {
  return (
    task.client?.supportsExperimental?.("teamWorkReadV1") === true &&
    task.client.supportsExperimental("continuousWorkReadV1") &&
    !task.isHistoryReadOnly?.()
  );
}

const id = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

export function projectSummary(
  value: unknown,
  threadId: string,
  workId: string,
  seen: Set<string>,
  includeReview = false,
  includeArtifacts = false,
): ProjectSummary {
  if (
    !isTeamGraph(value) ||
    value.threadId !== threadId ||
    value.workId !== workId ||
    !id(value.graphId) ||
    seen.has(value.graphId) ||
    !value.title.trim() ||
    !Number.isSafeInteger(value.graphRevision) ||
    value.graphRevision < 1 ||
    value.nodes.length < 1 ||
    value.nodes.length > 32 ||
    value.attempts.length > 96
  )
    throw Error("TEAM_REPLY_INVALID");
  seen.add(value.graphId);
  const nodes = new Set(value.nodes.map((node) => node.nodeId));
  const attempts = new Set<string>();
  const latest = new Map<string, (typeof value.attempts)[number]>();
  if (
    nodes.size !== value.nodes.length ||
    value.nodes.some(
      (node) =>
        !id(node.nodeId) ||
        !id(node.workId) ||
        !id(node.sourceThreadId) ||
        node.dependsOn.some((dep) => dep === node.nodeId || !nodes.has(dep)),
    )
  )
    throw Error("TEAM_REPLY_INVALID");
  for (const attempt of value.attempts) {
    const before = latest.get(attempt.nodeId);
    if (
      !nodes.has(attempt.nodeId) ||
      !id(attempt.attemptId) ||
      attempts.has(attempt.attemptId) ||
      attempt.generation !== (before?.generation ?? 0) + 1 ||
      attempt.generation > 3 ||
      (before && before.state !== "superseded")
    )
      throw Error("TEAM_REPLY_INVALID");
    latest.set(attempt.nodeId, attempt);
    attempts.add(attempt.attemptId);
  }
  if (
    ["completed", "waiting_review"].includes(value.state) &&
    (!id(value.resultId) || value.nodes.some((n) => latest.get(n.nodeId)?.state !== "verified"))
  )
    throw Error("TEAM_REPLY_INVALID");
  const artifacts = includeArtifacts ? value.nodes.flatMap((node) => {
    const attempt = latest.get(node.nodeId);
    if (attempt?.state !== "verified") return [];
    return [{
      title: node.title || node.nodeId,
      address: {
        threadId, workId, graphId: value.graphId, graphRevision: value.graphRevision,
        nodeId: node.nodeId, attemptId: attempt.attemptId, generation: attempt.generation,
      },
    }];
  }) : [];
  return {
    title: value.title,
    ...(artifacts.length ? { artifacts } : {}),
    state: value.state,
    ...(includeReview && id(value.resultId)
      ? {
          review: {
            threadId,
            workId,
            graphId: value.graphId,
            graphRevision: value.graphRevision,
            resultId: value.resultId,
          },
        }
      : {}),
    nodes: nodes.size,
    attempts: attempts.size,
  };
}

/** This endpoint is read-only. Partial pages may never stand in for an empty project. */
export async function readTeamProjects(task: TaskRuntime, active: () => boolean) {
  if (!supportsTeamRead(task)) throw Error("TEAM_UNAVAILABLE");
  const owner = captureTaskOwner(task);
  if (!owner) throw Error("TEAM_UNAVAILABLE");
  const { client, threadId } = owner;
  const verify = () => {
    if (!active() || !owner.current() || !supportsTeamRead(task)) throw Error("TEAM_OWNER_CHANGED");
  };
  let cursor: string | undefined;
  const cursors = new Set<string>();
  const workIds = new Set<string>();
  const projects: ProjectSummary[] = [];
  for (let page = 0; page < 10; page++) {
    verify();
    const view = await client.request<{
      items: { workId: string; threadId: string }[];
      partial?: boolean;
      nextCursor?: string;
    }>("work/list", cursor ? { cursor } : {}, 8000);
    verify();
    if (!Array.isArray(view?.items) || view.partial || view.items.length > 10)
      throw Error("TEAM_LIST_PARTIAL");
    for (const row of view.items) {
      if (row.threadId !== threadId) continue;
      if (!id(row.workId) || workIds.has(row.workId) || workIds.size >= 10)
        throw Error("TEAM_LIST_INVALID");
      workIds.add(row.workId);
    }
    if (view.nextCursor == null) break;
    if (
      typeof view.nextCursor !== "string" ||
      !view.nextCursor ||
      cursors.has(view.nextCursor) ||
      page === 9
    )
      throw Error("TEAM_LIST_PARTIAL");
    cursor = view.nextCursor;
    cursors.add(cursor);
  }
  const seen = new Set<string>();
  for (const workId of workIds) {
    verify();
    const result = await client.request<{ graphs: unknown[] }>("team/list", { threadId, workId }, 8000);
    verify();
    if (!Array.isArray(result?.graphs) || Object.keys(result).length !== 1 || result.graphs.length > 10)
      throw Error("TEAM_REPLY_INVALID");
    for (const graph of result.graphs)
      projects.push(projectSummary(
        graph, threadId, workId, seen, supportsTeamReview(task), supportsTeamArtifact(task),
      ));
  }
  return projects;
}

export function supportsTeamArtifact(task: TaskRuntime): boolean {
  return supportsTeamRead(task) && task.client?.supportsExperimental?.("teamArtifactReadV1") === true;
}

/** No device review journal, approval handle, or persisted report cache. */
export async function readTeamArtifact(
  task: TaskRuntime,
  address: TeamArtifactRead,
  active: () => boolean,
) {
  const owner = captureTaskOwner(task);
  if (!owner || !validArtifactRequest(address) || owner.threadId !== address.threadId)
    throw Error("TEAM_UNAVAILABLE");
  const verify = () => {
    if (!active() || !owner.current() || !supportsTeamArtifact(task))
      throw Error("TEAM_OWNER_CHANGED");
  };
  verify();
  const reply = await owner.client.request<{ graph?: unknown }>("team/artifact/read", address, 8000);
  verify();
  projectSummary(reply?.graph, address.threadId, address.workId, new Set());
  if (!validArtifactResponse(address, reply, (bytes) => bytesToHex(sha256(bytes))))
    throw Error("TEAM_REPLY_INVALID");
  return reply.artifact;
}
