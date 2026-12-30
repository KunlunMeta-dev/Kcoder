import { expect, test } from "vitest";
import { interactionTaskHref, matchesInteractionRouteLocator, parseInteractionRouteLocator } from "./locator";
import type { InteractionInboxRow, QuestionInteraction } from "@/runtime/task-runtime/types";

test.each([41, 0, "41", " legacy-id ", 'quotes"/中文'])('inbox links preserve exact request ID %j', requestId => {
  const row = { profileId: "profile", serverId: "target", threadId: "thread", kind: "question",
    requestId, interactionId: "question", turnId: "turn", appServerEpoch: "epoch" } as InteractionInboxRow;
  const href = interactionTaskHref(row);
  const locator = parseInteractionRouteLocator(href.params);
  expect(locator?.requestId).toBe(requestId);
  const question = { kind: "question", requestId, questionId: "question",
    owner: { threadId: "thread", turnId: "turn", appServerEpoch: "epoch" } } as QuestionInteraction;
  expect(matchesInteractionRouteLocator(question, locator!, "thread")).toBe(true);
  expect(matchesInteractionRouteLocator({ ...question, requestId: typeof requestId === "string" ? 41 : "41" },
    locator!, "thread")).toBe(false);
});

test.each(['""', '"   "', "-1", "1.5", "1e2", "true", "null", "{}", "[]", "9007199254740992"])(
  'inbox rejects invalid request encoding %s', requestId => {
    expect(parseInteractionRouteLocator({ kind: "question", requestId, interactionId: "question",
      turnId: "turn", appServerEpoch: "epoch" })).toBeNull();
  });
