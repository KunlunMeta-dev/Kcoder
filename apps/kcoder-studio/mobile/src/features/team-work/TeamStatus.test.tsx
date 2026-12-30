import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { expect, test, vi } from "vitest";
import { initLocale } from "@/i18n";
import { TeamStatus } from "./TeamStatus";
import { verifyTeamDevice } from "@/gateway/http";
vi.hoisted(() => Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }));
vi.mock("react-native", () => ({
  Text: "Text",
  View: "View",
  ActivityIndicator: "ActivityIndicator",
  Platform: { OS: "web" },
}));
vi.mock("@/components/ui", () => ({ Button: "Button" }));
vi.mock("../task/taskStyles", () => ({ useTaskAppearance: () => ({ styles: {}, colors: {} }) }));
vi.mock("@/gateway/http", async (original) => ({
  ...(await original<object>()),
  verifyTeamDevice: vi.fn(),
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  },
}));

test("mobile shows all reports before approval and requires a second deliberate action", async () => {
  initLocale("en");
  const snapshot = { threadId: "root", cwd: "/fixture", connected: true };
  const address = { threadId: "root", workId: "work", graphId: "project" };
  const graph = {
    ...address,
    graphRevision: 8,
    resultId: "9".repeat(64),
    title: "Review",
    state: "waiting_review",
    nodes: [{ nodeId: "one", workId: "member", sourceThreadId: "thread-1", dependsOn: [] }],
    attempts: [{ nodeId: "one", attemptId: "a", generation: 1, state: "verified" }],
  };
  const id = "a49aad3d-30b0-4540-a794-a9b235a121f2";
  vi.mocked(verifyTeamDevice).mockResolvedValue(id);
  let complete = false;
  const request = vi.fn(async (method: string) => {
    if (method === "work/list") return { items: [address] };
    if (method === "team/list")
      return { graphs: [complete ? { ...graph, state: "completed", graphRevision: 9 } : graph] };
    if (method === "team/artifact/read")
      return {
        graph,
        artifact: {
          nodeId: "one",
          attemptId: "a",
          generation: 1,
          review: "unreviewed",
          integrity: "verified",
          text: "abc",
          sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        },
      };
    if (method === "team/result/read")
      return { graph, outputs: [{ nodeId: "one", attemptId: "a", text: "Check the original change." }] };
    if (method === "team/review/challenge")
      return { reviewChallenge: "c49aad3d-30b0-4540-a794-a9b235a121f2" };
    if (method === "team/review/record") {
      complete = true;
      return {
        graph: { ...graph, state: "completed", graphRevision: 9 },
        operation: { requestId: id, method, graphId: "project", state: "accepted" },
      };
    }
    throw Error("Unexpected call");
  });
  const task = {
    snapshot,
    getSnapshot: () => snapshot,
    clientGeneration: 1,
    client: {
      request,
      supportsExperimental: () => true,
      getAppServerId: () => "local",
      matchesRuntimeOwner: () => true,
      isTransportOpen: () => true,
    },
    reconnectContext: {
      profile: { id: "device", deviceId: "device-1", authMode: "device" },
      server: { id: "local", transport: "local" },
      isCurrentInteractionOwner: () => true,
    },
  };
  let renderer: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(<TeamStatus task={task as never} />);
  });
  const press = async (testID: string) => {
    await act(async () => renderer.root.findByProps({ testID }).props.onPress());
  };
  await press("team-preview-a");
  expect(JSON.stringify(renderer!.toJSON())).toContain("Project not yet reviewed");
  expect(renderer!.root.findAllByProps({ testID: "team-approve" })).toHaveLength(0);
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    "work/list",
    "team/list",
    "team/artifact/read",
  ]);
  await press("team-preview-a");
  expect(JSON.stringify(renderer!.toJSON())).not.toContain("Project not yet reviewed");
  await press("team-inspect-0");
  expect(JSON.stringify(renderer!.toJSON())).toContain("Check the original change.");
  await press("team-approve");
  await press("team-cancel-review");
  expect(verifyTeamDevice).not.toHaveBeenCalled();
  await press("team-approve");
  await press("team-confirm-review");
  expect(verifyTeamDevice).toHaveBeenCalledTimes(1);
  expect(request.mock.calls.filter(([m]) => m === "team/review/record")).toHaveLength(1);
  expect(JSON.stringify(renderer!.toJSON())).not.toContain("Check the original change.");
  await act(async () => renderer.unmount());
});
