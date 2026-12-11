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
vi.mock("@/theme", () => ({
  useTheme: () => ({ colors: {} }),
  useThemedStyles: (factory: (colors: unknown) => unknown) => factory({}),
  radius: {}, spacing: {},
}));
vi.mock("@/i18n/use-locale", () => ({ useLocale: () => "en" }));
vi.mock("lucide-react-native", () => ({ CheckSquare: () => null, Circle: () => null, CircleDot: () => null, HelpCircle: () => null,
  ShieldCheck: () => null, Square: () => null }));
import { AsyncQuestionCard } from "./interaction-cards";

let renderer: ReactTestRenderer | undefined;
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });
afterEach(async () => { if (renderer) await act(async () => renderer!.unmount()); renderer = undefined; });
const node = (id: string) => renderer!.root.findAll(value => value.props.testID === id)[0]!;

async function setup(multiSelect = false) {
  const onSubmit = vi.fn();
  const record: AsyncQuestionRecord = {
    questionId: "question", requestId: "request", threadId: "thread", sourceTurnId: "turn",
    toolCallId: "tool", revision: 1, createdAtMs: 1, status: "pending",
    questions: ["mode", "__proto__"].map(id => ({ id, header: id, question: "Which mode?",
      multiSelect, options: [{ id: "fast", label: "Fast", description: "" }] })),
  };
  await act(async () => { renderer = create(<AsyncQuestionCard question={record}
    onAnswer={onSubmit} onCancel={async () => undefined} onRefresh={() => undefined} />); });
  const input = (index: number) => renderer!.root.findAllByType("input")[index]!;
  const type = async (index: number, text: string) => act(async () => input(index).props.onChangeText(text));
  const choose = async (id: string) => act(async () => node(`async-question-question-option-${id}-fast`).props.onPress());
  const submit = async () => act(async () => node("async-question-submit-question").props.onPress());
  return { onSubmit, input, type, choose, submit };
}

test.each([false, true])("async answers match State Unicode whitespace (multiSelect=%s)", async multi => {
  const f = await setup(multi);
  await f.type(0, "\u0085");
  await f.type(1, "peer answer");
  expect(node("async-question-submit-question").props.disabled).toBe(true);
  await f.submit();
  expect(f.onSubmit).not.toHaveBeenCalled();
  await f.type(0, " \uFEFF ");
  expect(node("async-question-submit-question").props.disabled).toBe(false);
  await f.submit();
  expect(f.onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    answers: { mode: { selectedOptionIds: [], text: " \uFEFF " },
      ["__proto__"]: { selectedOptionIds: [], text: "peer answer" } },
  }));
});

test("blank Unicode input keeps an async single-choice selection", async () => {
  const f = await setup();
  await f.choose("mode");
  await f.type(0, "\u0085");
  await f.type(1, "peer answer");
  expect(node("async-question-question-option-mode-fast").props.accessibilityState.checked).toBe(true);
  await f.submit();
  expect(f.onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    answers: { mode: { selectedOptionIds: ["fast"] },
      ["__proto__"]: { selectedOptionIds: [], text: "peer answer" } },
  }));
});
