import { afterEach, expect, test, vi } from "vitest";
import { GatewayRpcClient } from "./rpc";
import type { GatewayProfile, KCoderServer } from "./types";

vi.mock("./connection-routes", () => ({
  resolveGatewayRoute: async (profile: GatewayProfile) => profile.baseUrl,
  invalidateGatewayRoute: vi.fn(),
}));

const profile: GatewayProfile = {
  id: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:4173",
  accessToken: "fixture", expiresAt: 9_999_999_999_999, rpcToken: "fixture",
};
const target: KCoderServer = {
  id: "local", label: "Local", description: "Fixture", runtime: "kcoder", transport: "local",
};

class TestSocket {
  static OPEN = 1;
  static instance: TestSocket;
  readyState = TestSocket.OPEN;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  sent: { id?: number; method: string }[] = [];

  constructor() {
    TestSocket.instance = this;
    queueMicrotask(() => this.onopen?.());
  }

  send(raw: string) {
    const { id, method } = JSON.parse(raw);
    this.sent.push({ id, method });
    if (method === "initialize") {
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({
        id, result: { protocolVersion: "2026-07-27", capabilities: { experimental: { asyncUserQuestionsV1: true } } },
      }) }));
    }
  }

  close() {
    this.readyState = 3;
  }
}

afterEach(() => vi.unstubAllGlobals());

test.each(["local", "remote", "remote before close callback"])("drops queued question frames after a %s socket close", async (cause) => {
  vi.stubGlobal("WebSocket", TestSocket);
  const client = await GatewayRpcClient.connect(profile, target);
  const socket = TestSocket.instance;
  const emit = socket.onmessage!;
  const listener = vi.fn();
  const unsubscribe = client.subscribe(listener);
  const update = (revision: number) => emit({ data: JSON.stringify({
    method: "asyncQuestion/changed",
    params: { threadId: "original", question: { threadId: "original", questionId: "question", revision } },
  }) });

  try {
    update(1);
    expect(listener).toHaveBeenCalledOnce();
    const answer = client.request("asyncQuestion/answer", {
      threadId: "original", questionId: "question", submissionId: "submission", expectedRevision: 1,
      answers: { item: { text: "Original answer" } },
    }).then(() => ({ delivery: "confirmed" }), error => error);

    if (cause === "local") {
      client.close();
    } else {
      socket.close();
      if (cause === "remote before close callback") {
        update(2);
        emit({ data: JSON.stringify({
          id: socket.sent.at(-1)!.id,
          result: { accepted: true },
        }) });
      }
      socket.onclose?.();
      expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ method: "connection/closed" }));
    }
    expect(await answer).toMatchObject({ delivery: "unknown" });
    expect(listener.mock.calls.map(([message]) => message.method)).toEqual(
      cause === "local" ? ["asyncQuestion/changed"] : ["asyncQuestion/changed", "connection/closed"],
    );
    listener.mockClear();

    update(2);
    expect(listener).not.toHaveBeenCalled();
    expect(socket.sent.map(({ method }) => method)).toEqual(["initialize", "initialized", "asyncQuestion/answer"]);
  } finally {
    unsubscribe();
    client.close();
  }
});
