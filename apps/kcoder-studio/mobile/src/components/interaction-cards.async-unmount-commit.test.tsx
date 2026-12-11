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
import { AsyncQuestionCard, AsyncQuestionListError } from "./interaction-cards";

let renderer: ReactTestRenderer | undefined;
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });
afterEach(async () => { if (renderer) await act(async () => renderer!.unmount()); renderer = undefined; });

const question: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "original-thread",
  sourceTurnId: "turn", toolCallId: "tool", revision: 1, createdAtMs: 1, status: "pending",
  questions: [{ id: "item", header: "Mode", question: "Which mode?", multiSelect: false, options: [] }],
};
const node = (id: string) => renderer!.root.findAll(value => value.props.testID === id)[0]!;

test.each(["submit", "cancel", "continue-delivery"])(
  "a queued async-question %s cannot dispatch during its unmount commit",
  async action => {
    const answer = vi.fn(async () => undefined);
    const cancel = vi.fn(async () => undefined);
    const record: AsyncQuestionRecord = action === "continue-delivery"
      ? { ...question, status: "queued", revision: 2, answer: {
          submissionId: "original-submission", acceptedAtMs: 2, answers: { item: { text: "saved answer" } },
        } }
      : question;
    let queued!: () => void;
    function Host({ visible }: { visible: boolean }) {
      React.useLayoutEffect(() => {
        // Model a native press already queued when navigation removes the card.
        // Layout runs after removal, before the departed card's passive cleanup.
        if (!visible) queued();
      }, [visible]);
      return visible ? <AsyncQuestionCard question={record} onAnswer={answer}
        onCancel={cancel} onRefresh={() => undefined} /> : null;
    }
    await act(async () => { renderer = create(<Host visible />); });
    if (action === "submit")
      await act(async () => renderer!.root.findByType("input").props.onChangeText("original draft"));
    queued = node(`async-question-${action}-question`).props.onPress;
    await act(async () => { renderer!.update(<Host visible={false} />); });
    expect(answer).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  },
);

test.each(["list-error", "delivery-unknown", "standalone-list-error"])(
  "a queued async-question refresh from %s cannot read after unmount",
  async state => {
    const refresh = vi.fn();
    const operation = vi.fn(async () => undefined);
    const record: AsyncQuestionRecord = state === "delivery-unknown"
      ? { ...question, status: "delivery_unknown", revision: 3, deliveryError: "Receipt unavailable",
          answer: { submissionId: "saved", acceptedAtMs: 2, answers: { item: { text: "saved answer" } } } }
      : question;
    const refreshId = state === "standalone-list-error" ? "async-question-list-retry"
      : state === "list-error" ? "async-question-refresh" : "async-question-check-question";
    let queued!: () => void;
    function Host({ visible }: { visible: boolean }) {
      React.useLayoutEffect(() => {
        if (!visible) queued();
      }, [visible]);
      if (visible && state === "standalone-list-error")
        return <AsyncQuestionListError error="Original task unavailable" onRefresh={refresh} />;
      return visible ? <AsyncQuestionCard question={record} disabled
        listError={state === "list-error" ? "Original task unavailable" : undefined}
        onAnswer={operation} onCancel={operation} onRefresh={refresh} /> : null;
    }
    await act(async () => { renderer = create(<Host visible />); });
    queued = node(refreshId).props.onPress;
    await act(async () => { queued(); });
    expect(refresh).toHaveBeenCalledTimes(1);
    refresh.mockClear();
    await act(async () => { renderer!.update(<Host visible={false} />); });
    expect(refresh).not.toHaveBeenCalled();
    expect(operation).not.toHaveBeenCalled();
  },
);
