import React from "react";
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

for (const action of ["submit", "cancel", "continue-delivery"] as const) {
  const transitions = action === "continue-delivery"
    ? ["peer answer", "task interruption", "runtime busy"]
    : ["peer answer", "peer cancellation", "task interruption", "runtime busy"];
  test.each(transitions)(
    `a queued async ${action} cannot outlive %s`, async transition => {
      const operation = vi.fn(async (_input: unknown) => {});
      const initial: AsyncQuestionRecord = action === "continue-delivery"
        ? { ...question, revision: 2, status: "queued", answer: {
            submissionId: "saved", acceptedAtMs: 2, answers: { item: { text: "saved answer" } },
          } }
        : question;
      const card = (record = initial, busy = false) => <AsyncQuestionCard question={record}
        busy={busy} onAnswer={operation} onCancel={operation} onRefresh={() => undefined} />;
      await act(async () => { renderer = create(card()); });
      if (action === "submit")
        await act(async () => renderer!.root.findByType("input").props.onChangeText("original draft"));
      const queuedPress = node(`async-question-${action}-question`).props.onPress;
      // The task and question stay mounted while another client settles the
      // question, or the runtime starts a mutation outside this card.
      const updated: AsyncQuestionRecord = transition === "runtime busy" ? initial : {
        ...initial, revision: initial.revision + 1,
        status: transition === "peer answer" ? "context_applied"
          : transition === "peer cancellation" && !initial.answer ? "cancelled" : "stale",
        ...(transition === "peer answer" && !initial.answer ? { answer: {
          submissionId: "peer", acceptedAtMs: 3, answers: { item: { text: "peer answer" } },
        } } : {}),
      };
      await act(async () => renderer!.update(card(updated, transition === "runtime busy")));
      await act(async () => { queuedPress(); });
      expect(operation).not.toHaveBeenCalled();
      if (transition === "runtime busy") {
        await act(async () => renderer!.update(card()));
        // Recovery must not revive the pre-busy press, or discard the draft.
        await act(async () => { queuedPress(); });
        expect(operation).not.toHaveBeenCalled();
        if (action === "submit")
          expect(renderer!.root.findByType("input").props.value).toBe("original draft");
        await act(async () => { node(`async-question-${action}-question`).props.onPress(); });
        expect(operation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          questionId: initial.questionId, expectedRevision: initial.revision,
        }));
      }
    },
  );
}

test("queued field events cannot alter a draft across runtime busy and recovery", async () => {
  const operation = vi.fn(async () => {});
  const record = { ...question, questions: [{ ...question.questions[0], multiSelect: true,
    options: [{ id: "fast", label: "Fast", description: "" }] }] };
  const card = (busy = false) => <AsyncQuestionCard question={record} busy={busy}
    onAnswer={operation} onCancel={operation} onRefresh={() => undefined} />;
  await act(async () => { renderer = create(card()); });
  const queuedText = renderer!.root.findByType("input").props.onChangeText;
  const queuedToggle = node("async-question-question-option-item-fast").props.onPress;
  await act(async () => renderer!.update(card(true)));
  await act(async () => renderer!.update(card()));
  await act(async () => {
    renderer!.root.findByType("input").props.onChangeText("current draft");
    node("async-question-question-option-item-fast").props.onPress();
  });
  await act(async () => { queuedText("obsolete draft"); queuedToggle(); });
  expect(renderer!.root.findByType("input").props.value).toBe("current draft");
  expect(node("async-question-question-option-item-fast").props.accessibilityState.checked).toBe(true);
  expect(operation).not.toHaveBeenCalled();
});

test("a queued submit cannot send the draft from before an edit", async () => {
  const answer = vi.fn(async (_input: unknown) => {});
  await act(async () => {
    renderer = create(<AsyncQuestionCard question={question} onAnswer={answer}
      onCancel={async () => {}} onRefresh={() => undefined} />);
  });
  const input = () => renderer!.root.findByType("input");
  const submit = () => node("async-question-submit-question").props.onPress;
  await act(async () => input().props.onChangeText("obsolete draft"));
  const queuedSubmit = submit();
  await act(async () => input().props.onChangeText("current draft"));
  await act(async () => queuedSubmit());
  expect(answer).not.toHaveBeenCalled();
  expect(input().props.value).toBe("current draft");
  await act(async () => submit()());
  expect(answer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    answers: { item: { selectedOptionIds: [], text: "current draft" } },
  }));
});
