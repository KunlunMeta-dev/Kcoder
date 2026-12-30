import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AsyncQuestionRecord, QuestionInteraction } from "@/runtime/task-runtime/types";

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
vi.mock("lucide-react-native", () => ({ CheckSquare: "CheckSquare", Circle: "Circle", CircleDot: "CircleDot", HelpCircle: () => null,
  ShieldCheck: () => null, Square: "Square" }));
import { AsyncQuestionCard, QuestionCard } from "./interaction-cards";

let renderer: ReactTestRenderer | undefined;
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });
afterEach(async () => { if (renderer) await act(async () => renderer!.unmount()); renderer = undefined; });
const node = (id: string) => renderer!.root.findAll(value => value.props.testID === id)[0]!;

async function setup(multiSelect = false, asynchronous = false) {
  const onSubmit = vi.fn();
  const interaction: QuestionInteraction = { kind: "question", requestId: 11, questionId: "question",
    owner: { profileId: "profile", profileAuthorizationScopeKey: "scope", serverId: "target",
      appServerId: "server", serverConfigIdentity: "config", threadId: "thread", turnId: "turn",
      appServerEpoch: "epoch", runtimeInstanceNonce: 1, profileActivationEpoch: 1,
      originClientGeneration: 1, status: "pending" },
    questions: ["mode", "__proto__"].map(id => ({ id, header: id, prompt: "Which mode?",
      allowsFreeform: true, multiSelect, options: [{ label: "Fast", value: "fast" }] })),
  };
  const record: AsyncQuestionRecord = {
    questionId: "question", requestId: "request", threadId: "thread", sourceTurnId: "turn",
    toolCallId: "tool", revision: 1, createdAtMs: 1, status: "pending",
    questions: interaction.questions.map(item => ({ id: item.id, header: item.header,
      question: item.prompt, multiSelect, options: [{ id: "fast", label: "Fast", description: "" }] })),
  };
  await act(async () => { renderer = create(asynchronous
    ? <AsyncQuestionCard question={record} onAnswer={onSubmit} onCancel={async () => undefined} onRefresh={() => undefined} />
    : <QuestionCard interaction={interaction} onSubmit={onSubmit} onCancel={() => undefined} />); });
  const prefix = asynchronous ? "async-question-question" : "question";
  const input = (index: number) => renderer!.root.findAllByType("input")[index]!;
  const type = async (index: number, text: string) => act(async () => input(index).props.onChangeText(text));
  const choose = async (id: string) => act(async () => node(`${prefix}-option-${id}-fast`).props.onPress());
  const submit = async () => act(async () => node(asynchronous ? "async-question-submit-question" : "question-submit").props.onPress());
  return { onSubmit, input, type, choose, submit };
}

test("selecting a single option replaces only that question's previous free text", async () => {
  const f = await setup();
  expect(node("question-option-mode-fast").findAllByType("Circle" as never)).toHaveLength(1);
  await f.type(0, "old mode answer");
  await f.type(1, "keep peer answer");
  await f.choose("mode");
  expect(f.input(0).props.value).toBe("");
  expect(f.input(1).props.value).toBe("keep peer answer");
  expect(node("question-option-mode-fast").props.accessibilityState.checked).toBe(true);
  expect(node("question-option-mode-fast").findAllByType("CircleDot" as never)).toHaveLength(1);
  await f.submit();
  expect(f.onSubmit).toHaveBeenCalledExactlyOnceWith(JSON.parse('{"mode":["fast"],"__proto__":["keep peer answer"]}'));
});

test("entering a single free-text answer deselects the prior option for the original item", async () => {
  const f = await setup();
  await f.choose("mode");
  await f.choose("__proto__");
  await f.type(1, "replacement answer");
  expect(node("question-option-__proto__-fast").props.accessibilityState.checked).toBe(false);
  expect(node("question-option-mode-fast").props.accessibilityState.checked).toBe(true);
  await f.submit();
  expect(f.onSubmit).toHaveBeenCalledExactlyOnceWith(JSON.parse('{"mode":["fast"],"__proto__":["replacement answer"]}'));
});

test("multiple choice retains both free text and selected options in either edit order", async () => {
  const f = await setup(true);
  expect(node("question-option-mode-fast").findAllByType("Square" as never)).toHaveLength(1);
  await f.type(0, "mode detail");
  await f.choose("mode");
  await f.choose("__proto__");
  await f.type(1, "peer detail");
  expect(f.input(0).props.value).toBe("mode detail");
  expect(node("question-option-__proto__-fast").props.accessibilityState.checked).toBe(true);
  expect(node("question-option-__proto__-fast").findAllByType("CheckSquare" as never)).toHaveLength(1);
  await f.submit();
  expect(f.onSubmit).toHaveBeenCalledExactlyOnceWith(JSON.parse('{"mode":["fast","mode detail"],"__proto__":["fast","peer detail"]}'));
});


test.each([false, true])("async option after free text keeps only the intended answer (multiSelect=%s)", async multi => {
  const f = await setup(multi, true);
  await f.type(0, "  old mode answer  ");
  await f.type(1, "  keep peer answer  ");
  await f.choose("mode");
  expect.soft(f.input(0).props.value).toBe(multi ? "  old mode answer  " : "");
  expect(f.input(1).props.value).toBe("  keep peer answer  ");
  expect(node("async-question-question-option-mode-fast").props.accessibilityState.checked).toBe(true);
  await f.submit();
  expect(f.onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    answers: {
      mode: { selectedOptionIds: ["fast"], ...(multi ? { text: "  old mode answer  " } : {}) },
      ["__proto__"]: { selectedOptionIds: [], text: "  keep peer answer  " },
    },
  }));
});

test.each([false, true])("async free text after an option keeps only the intended answer (multiSelect=%s)", async multi => {
  const f = await setup(multi, true);
  await f.choose("mode");
  await f.choose("__proto__");
  await f.type(1, "  replacement answer  ");
  expect.soft(node("async-question-question-option-__proto__-fast").props.accessibilityState.checked).toBe(multi);
  expect(node("async-question-question-option-mode-fast").props.accessibilityState.checked).toBe(true);
  await f.submit();
  expect(f.onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    answers: {
      mode: { selectedOptionIds: ["fast"] },
      ["__proto__"]: { selectedOptionIds: multi ? ["fast"] : [], text: "  replacement answer  " },
    },
  }));
});


test.each([false, true])("ordinary answers preserve exact free text (multiSelect=%s)", async multi => {
  const f = await setup(multi);
  const text = "  first line\n    indented second line\n";
  if (multi) await f.choose("mode");
  await f.type(0, text);
  await f.type(1, "  peer answer\n");
  await f.submit();
  expect(f.onSubmit).toHaveBeenCalledExactlyOnceWith({
    mode: [...(multi ? ["fast"] : []), text],
    ["__proto__"]: ["  peer answer\n"],
  });
});

test("ordinary blank Unicode input does not replace a selected answer", async () => {
  const f = await setup();
  await f.choose("mode");
  await f.type(0, "\u0085");
  await f.type(1, "peer answer");
  expect(node("question-option-mode-fast").props.accessibilityState.checked).toBe(true);
  await f.submit();
  expect(f.onSubmit).toHaveBeenCalledExactlyOnceWith({ mode: ["fast"], ["__proto__"]: ["peer answer"] });
});

test("ordinary answers reject Rust whitespace and retain Unicode content", async () => {
  const f = await setup();
  await f.type(0, "\u0085");
  await f.type(1, "peer answer");
  expect(node("question-submit").props.disabled).toBe(true);
  await f.type(0, " \uFEFF ");
  expect(node("question-submit").props.disabled).toBe(false);
  await f.submit();
  expect(f.onSubmit).toHaveBeenCalledExactlyOnceWith({ mode: [" \uFEFF "], ["__proto__"]: ["peer answer"] });
});
