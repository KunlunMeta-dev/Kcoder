import React, { StrictMode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AsyncQuestionRecord } from "@/runtime/task-runtime/types";

vi.mock("./ui", () => ({ Button: "button" }));
vi.mock("react-native", () => ({
  Platform: { OS: "web" }, Pressable: "button", ScrollView: "div",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: "span", TextInput: "input", View: "div",
}));
vi.mock("@/theme", () => {
  const colors = new Proxy({}, { get: (_target, key) => String(key) });
  return { useTheme: () => ({ colors }), useThemedStyles: (factory: (colors: unknown) => unknown) => factory(colors),
    radius: {}, spacing: {} };
});
vi.mock("@/i18n/use-locale", () => ({ useLocale: () => "en" }));
vi.mock("lucide-react-native", () => ({ CheckSquare: () => null, Circle: () => null, CircleDot: () => null, HelpCircle: () => null,
  ShieldCheck: () => null, Square: () => null }));
import { AsyncQuestionCard } from "./interaction-cards";

let renderer: ReactTestRenderer | undefined;
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });
afterEach(async () => { if (renderer) await act(async () => renderer!.unmount()); renderer = undefined; });

const question: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "original-thread",
  sourceTurnId: "turn", toolCallId: "tool", revision: 1, createdAtMs: 1, status: "pending",
  questions: [{ id: "item", header: "Mode", question: "Which mode?", multiSelect: false, options: [] }],
};
const node = (id: string) => renderer!.root.findAll(value => value.props.testID === id)[0]!;

for (const action of ["answer", "cancel", "continue"] as const) {
  test.each(["unmount", "replace task"])(
    `a queued ${action} press cannot mutate the previous task after %s`, async transition => {
      const record: AsyncQuestionRecord = action === "continue" ? { ...question, revision: 2, status: "queued",
        answer: { submissionId: "saved", acceptedAtMs: 2, answers: { item: { text: "saved answer" } } } } : question;
      const original = vi.fn(async (_input: unknown) => {});
      const replacement = vi.fn(async (_input: unknown) => {});
      const card = (record: AsyncQuestionRecord, operation: typeof original) => <AsyncQuestionCard
        question={record} onAnswer={operation} onCancel={operation} onRefresh={() => undefined} />;
      await act(async () => { renderer = create(card(record, original)); });
      if (action === "answer")
        await act(async () => renderer!.root.findByType("input").props.onChangeText("original draft"));
      const button = `async-question-${action === "answer" ? "submit" : action === "continue" ? "continue-delivery" : "cancel"}-question`;
      const queuedPress = node(button).props.onPress;
      if (transition === "unmount") {
        await act(async () => renderer!.unmount());
        renderer = undefined;
      } else {
        await act(async () => renderer!.update(card({ ...record, threadId: "replacement-thread" }, replacement)));
      }
      // The original background runtime can remain live after leaving its card.
      // Only the UI lifetime can reject a native press queued before unmount.
      await act(async () => { await queuedPress(); });
      expect(original).not.toHaveBeenCalled();
      expect(replacement).not.toHaveBeenCalled();
      if (transition === "replace task") {
        if (action === "answer")
          await act(async () => renderer!.root.findByType("input").props.onChangeText("current draft"));
        await act(async () => { await node(button).props.onPress(); });
        expect(replacement).toHaveBeenCalledTimes(1);
      }
    },
  );
}

test("the current card remains actionable after StrictMode effect replay", async () => {
  const onAnswer = vi.fn(async (_input: unknown) => {});
  await act(async () => { renderer = create(<StrictMode><AsyncQuestionCard question={question}
    onAnswer={onAnswer} onCancel={async () => {}} onRefresh={() => undefined} /></StrictMode>); });
  await act(async () => renderer!.root.findByType("input").props.onChangeText("current draft"));
  await act(async () => { await node("async-question-submit-question").props.onPress(); });
  expect(onAnswer).toHaveBeenCalledTimes(1);
});
