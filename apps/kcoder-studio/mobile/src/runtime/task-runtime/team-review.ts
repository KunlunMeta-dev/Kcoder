import {
  isTeamGraph,
  isTeamOperation,
  isTeamOutput,
} from "../../../../shared/generated/contractGuards.mjs";
import type { TeamOutput } from "../../../../shared/generated/contracts";
import { TEAM_OUTPUT_MAX_BYTES } from "../../../../shared/teamLibrary.mjs";
import { verifyTeamDevice } from "@/gateway/http";
import { MobileRpcError } from "@/gateway/rpc";
import { reviewReceipt } from "@/storage/team-review";
import type { TaskRuntime } from "./core";
import { captureTaskOwner } from "./task-owner";
import { projectSummary, supportsTeamReview, type ProjectRef, type ReviewRef } from "./team-projects";

const method = "team/review/record";
type Decision = "approve" | "reject";
type Reply = { operation?: unknown; graph?: unknown; outputs?: unknown };
type Approval = { outputs: TeamOutput[]; revision: number };
const pending = new WeakMap<Approval, (choice: Decision) => Promise<void>>();

function reviewOwner(task: TaskRuntime, ref: ProjectRef, active: () => boolean) {
  const owner = captureTaskOwner(task);
  if (!owner || owner.threadId !== ref.threadId || !supportsTeamReview(task))
    throw Error("TEAM_OWNER_CHANGED");
  const current = () => active() && owner.current() && supportsTeamReview(task);
  const verify = () => {
    if (!current()) throw Error("TEAM_OWNER_CHANGED");
  };
  verify();
  const address = { threadId: owner.threadId, workId: ref.workId, graphId: ref.graphId };
  const profile = owner.context.profile;
  const journal = reviewReceipt(profile.id, JSON.stringify([owner.scope, address]), current);
  return { profile, current, verify, client: owner.client, address, journal };
}

function matches(operation: unknown, requestId: string, ref: ProjectRef) {
  return (
    isTeamOperation(operation) &&
    operation.graphId === ref.graphId &&
    operation.method === method &&
    operation.state === "accepted" &&
    operation.requestId === requestId
  );
}

export async function checkTeamReview(task: TaskRuntime, ref: ProjectRef, active: () => boolean) {
  const { client, journal, verify } = reviewOwner(task, ref, active);
  const requestId = await journal.read();
  verify();
  if (!requestId) return "none";
  const reply = await client.request<Reply>(
    "team/operation/read",
    { threadId: ref.threadId, workId: ref.workId, method, requestId },
    8000,
  );
  verify();
  if (!reply || Object.keys(reply).length !== 1 || !Object.hasOwn(reply, "operation"))
    throw Error("TEAM_REPLY_INVALID");
  if (reply.operation === null) return "pending";
  if (!matches(reply.operation, requestId, ref)) throw Error("TEAM_REPLY_INVALID");
  await journal.clear(requestId);
  verify();
  return "confirmed";
}

export async function inspectTeamReview(
  task: TaskRuntime,
  ref: ReviewRef,
  active: () => boolean,
): Promise<Approval> {
  const { client, profile, journal, current, verify, address } = reviewOwner(task, ref, active);
  if (await journal.read()) throw Error("TEAM_REVIEW_PENDING");
  verify();
  const reply = await client.request<Reply>("team/result/read", address, 8000);
  verify();
  const graph = reply?.graph,
    outputs = reply?.outputs;
  if (
    !isTeamGraph(graph) ||
    graph.graphId !== address.graphId ||
    graph.graphRevision !== ref.graphRevision ||
    graph.resultId !== ref.resultId ||
    graph.state !== "waiting_review" ||
    !Array.isArray(outputs) ||
    outputs.length !== graph.nodes.length ||
    Object.keys(reply).some((k) => !["graph", "outputs", "operation"].includes(k)) ||
    (reply.operation != null &&
      (!isTeamOperation(reply.operation) ||
        reply.operation.graphId !== address.graphId ||
        reply.operation.method.startsWith("team/integration/")))
  )
    throw Error("TEAM_REVIEW_CHANGED");
  projectSummary(graph, address.threadId, address.workId, new Set());
  const latest = new Map(graph.attempts.map((a) => [a.nodeId, a]));
  const result: TeamOutput[] = [];
  for (const item of outputs) {
    if (
      !isTeamOutput(item) ||
      !item.text.trim() ||
      new TextEncoder().encode(item.text).byteLength > TEAM_OUTPUT_MAX_BYTES ||
      latest.get(item.nodeId)?.attemptId !== item.attemptId ||
      !latest.delete(item.nodeId)
    )
      throw Error("TEAM_REPLY_INVALID");
    result.push(item);
  }
  if (latest.size) throw Error("TEAM_REPLY_INVALID");
  const form = { outputs: result, revision: graph.graphRevision };
  const bound = { ...address, resultId: graph.resultId, graphRevision: graph.graphRevision };
  pending.set(form, async (action) => {
    verify();
    if (action !== "approve" && action !== "reject") throw Error("TEAM_REVIEW_CHANGED");
    const input = { ...bound, action };
    const challenge = await client.request<{ reviewChallenge: string }>(
      "team/review/challenge",
      input,
      8000,
    );
    verify();
    if (
      !challenge ||
      Object.keys(challenge).length !== 1 ||
      typeof challenge.reviewChallenge !== "string" ||
      !/^[0-9a-f-]{36}$/.test(challenge.reviewChallenge)
    )
      throw Error("TEAM_REVIEW_CHANGED");
    const requestId = await verifyTeamDevice(profile, challenge.reviewChallenge, current);
    verify();
    await journal.begin(requestId);
    verify();
    try {
      const saved = await client.request<Reply>(method, { ...input, requestId }, 15000);
      verify();
      if (
        !matches(saved?.operation, requestId, bound) ||
        !isTeamGraph(saved?.graph) ||
        saved.graph.graphId !== bound.graphId ||
        saved.graph.workId !== bound.workId ||
        saved.graph.threadId !== bound.threadId ||
        saved.graph.graphRevision <= bound.graphRevision ||
        saved.graph.state !== (action === "approve" ? "completed" : "stopped")
      )
        throw Error("TEAM_REVIEW_UNKNOWN");
    } catch (error) {
      if (
        current() &&
        error instanceof MobileRpcError &&
        (error.delivery === "not-sent" ||
          (error.reason === "remote" && [-32601, -32602, -32023].includes(error.code)))
      )
        await journal.clear(requestId);
      throw error;
    }
    await journal.clear(requestId);
    verify();
  });
  return form;
}

export async function submitTeamReview(approval: Approval, action: Decision) {
  const send = pending.get(approval);
  if (!send) throw Error("TEAM_REVIEW_CHANGED");
  pending.delete(approval);
  await send(action);
}
