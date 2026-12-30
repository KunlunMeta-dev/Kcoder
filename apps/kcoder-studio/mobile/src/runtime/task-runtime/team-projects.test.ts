import { expect, test, vi } from "vitest";
import type { TaskRuntime } from "./core";
import { readTeamArtifact, readTeamProjects } from "./team-projects";

const source = { threadId: "thread", workId: "original" };
const graph = {
  ...source,
  graphId: "graph",
  graphRevision: 1,
  title: "Report",
  state: "running",
  nodes: [
    { nodeId: "a", sourceThreadId: "member", workId: "worker", dependsOn: [] },
  ],
  attempts: [],
};
function fixture() {
  const snapshot = { threadId: "thread", connected: true, cwd: "/original" };
  let granted = true;
  const request = vi.fn();
  const runtime = {
    client: {
      request,
      supportsExperimental: (name: string) =>
        ["continuousWorkReadV1", "teamWorkReadV1"].includes(name),
      getAppServerId: () => "server-1",
      isTransportOpen: () => true,
      matchesRuntimeOwner: () => true,
    },
    clientGeneration: 3,
    snapshot,
    getSnapshot: () => snapshot,
    reconnectContext: {
      profile: { id: "p" },
      server: { id: "s", transport: "local" },
      profileActivationEpoch: 2,
      isCurrentInteractionOwner: () => granted,
    },
  };
  return {
    read: () => readTeamProjects(runtime as unknown as TaskRuntime, () => true),
    request,
    runtime,
    revoke: () => {
      granted = false;
    },
  };
}

test("a late project result is discarded after an account or transport generation change", async () => {
  for (const change of ["generation", "account", "host", "connection"]) {
    const f = fixture();
    f.request
      .mockResolvedValueOnce({ items: [source] })
      .mockImplementationOnce(async () => {
        if (change === "generation") f.runtime.clientGeneration++;
        if (change === "account") f.revoke();
        if (change === "connection")
          f.runtime.client.isTransportOpen = () => false;
        if (change === "host")
          f.runtime.client.getAppServerId = () => "server-2";
        return { graphs: [graph] };
      });
    await expect(f.read()).rejects.toThrow("TEAM_OWNER_CHANGED");
    expect(f.request).toHaveBeenCalledTimes(2);
  }
});

test("a partial, repeated or cyclic directory cannot expose an apparently complete project list", async () => {
  const f = fixture();
  f.request
    .mockResolvedValueOnce({ items: [], nextCursor: "a" })
    .mockResolvedValueOnce({ items: [], nextCursor: "b" })
    .mockResolvedValueOnce({ items: [source], nextCursor: "a" })
    .mockResolvedValueOnce({ items: [] })
    .mockResolvedValueOnce({ graphs: [graph] });
  await expect(f.read()).rejects.toThrow("TEAM_LIST_PARTIAL");
  expect(f.request).toHaveBeenCalledTimes(3);
  for (const response of [
    { items: [source], partial: true },
    { items: [source, source] },
  ]) {
    const g = fixture();
    g.request.mockResolvedValueOnce(response);
    await expect(g.read()).rejects.toThrow();
    expect(g.request).toHaveBeenCalledTimes(1);
  }
});

test("terminal projects require unique latest verified attempts and a complete result reference", async () => {
  const verified = {
    attemptId: "receipt",
    state: "verified",
    generation: 1,
    nodeId: "a",
  };
  const good = {
    ...graph,
    state: "completed",
    attempts: [verified],
    resultId: "id",
  };
  for (const result of [
    { graphs: [good], partial: true },
    { graphs: [good], nextCursor: "too-many" },
    { graphs: [good, good] },
    { graphs: [{ ...good, attempts: [] }] },
    { graphs: [{ ...good, resultId: null }] },
    {
      graphs: [
        {
          ...good,
          attempts: [
            verified,
            { ...verified, attemptId: "later", generation: 2, state: "failed" },
          ],
        },
      ],
    },
  ]) {
    const f = fixture();
    f.request
      .mockResolvedValueOnce({ items: [source] })
      .mockResolvedValueOnce(result);
    await expect(f.read()).rejects.toThrow("TEAM_REPLY_INVALID");
  }
  const f = fixture();
  f.request
    .mockResolvedValueOnce({ items: [source] })
    .mockResolvedValueOnce({ graphs: [good] });
  await expect(f.read()).resolves.toEqual([
    { title: "Report", state: "completed", nodes: 1, attempts: 1 },
  ]);
  expect(f.request.mock.calls.map((c) => c[0])).toEqual([
    "work/list",
    "team/list",
  ]);
});

test("verified mobile previews bind one original attempt and discard stale or forged bodies", async () => {
  const f = fixture();
  const owner = f.runtime as unknown as TaskRuntime;
  const ref = { ...source, graphId: "graph", graphRevision: 1, nodeId: "a", attemptId: "one", generation: 1 };
  const read = () => readTeamArtifact(owner, ref, () => true);
  await expect(read()).rejects.toThrow();
  expect(f.request).not.toHaveBeenCalled();
  f.runtime.client.supportsExperimental = name =>
    ["continuousWorkReadV1", "teamWorkReadV1", "teamArtifactReadV1"].includes(name);
  const partial = {
    ...graph, state: "needs_reconciliation",
    nodes: [...graph.nodes, { nodeId: "b", workId: "worker-b", sourceThreadId: "other", dependsOn: [] }],
    attempts: [
      { nodeId: "a", attemptId: "one", state: "verified", generation: 1 },
      { nodeId: "b", attemptId: "two", state: "uncertain", generation: 1 },
    ],
  };
  const artifact = {
    nodeId: "a", attemptId: "one", generation: 1, review: "unreviewed", integrity: "verified",
    text: "abc", sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  };
  f.request.mockResolvedValueOnce({ items: [source] }).mockResolvedValueOnce({ graphs: [partial] });
  const [summary] = await f.read();
  expect(summary.review).toBeUndefined();
  expect(summary.artifacts).toEqual([{ title: "a", address: ref }]);
  f.request.mockResolvedValueOnce({ graph: partial, artifact });
  await expect(read()).resolves.toEqual(artifact);
  for (const payload of [
    { graph: partial, artifact, outputs: [] },
    { graph: partial, artifact: { ...artifact, text: "altered" } },
    { graph: { ...partial, graphRevision: 2 }, artifact },
    { graph: partial, artifact: { ...artifact, attemptId: "two" } },
  ]) {
    f.request.mockResolvedValueOnce(payload);
    await expect(read()).rejects.toThrow();
  }
  f.request.mockImplementationOnce(async () => {
    f.revoke();
    return { graph: partial, artifact };
  });
  await expect(read()).rejects.toThrow("TEAM_OWNER_CHANGED");
  expect(f.request.mock.calls.slice(2).every(([method]) => method === "team/artifact/read")).toBe(true);
});
