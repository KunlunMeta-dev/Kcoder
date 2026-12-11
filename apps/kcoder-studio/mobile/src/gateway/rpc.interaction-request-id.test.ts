import { expect, test, vi } from "vitest";
import { GatewayRpcClient } from "./rpc";

test.each([" original-id ", "41", 41, 0])('interaction responses retain wire ID %j', id => {
  const send = vi.fn();
  const client = { send } as unknown as GatewayRpcClient;
  GatewayRpcClient.prototype.respond.call(client, id, { answers: { item: { answers: ["Original"] } } });
  expect(send).toHaveBeenLastCalledWith({ jsonrpc: "2.0", id,
    result: { answers: { item: { answers: ["Original"] } } } });
  GatewayRpcClient.prototype.respondError.call(client, id, -32800, "Cancelled");
  expect(send).toHaveBeenLastCalledWith({ jsonrpc: "2.0", id,
    error: { code: -32800, message: "Cancelled" } });
});
