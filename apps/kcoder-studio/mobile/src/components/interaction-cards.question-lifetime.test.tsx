import React, { StrictMode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { QuestionInteraction } from "@/runtime/task-runtime/types";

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
import { QuestionCard } from "./interaction-cards";

let renderer: ReactTestRenderer | undefined;
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });
afterEach(async () => { if (renderer) await act(async () => renderer!.unmount()); renderer = undefined; });

const question: QuestionInteraction = {
  kind: "question", requestId: 500, questionId: "question",
  owner: { profileId: "profile", profileAuthorizationScopeKey: "scope", serverId: "target",
    appServerId: "server", serverConfigIdentity: "configuration", threadId: "original-thread",
    turnId: "turn", appServerEpoch: "epoch", runtimeInstanceNonce: 1,
    profileActivationEpoch: 1, originClientGeneration: 1, status: "pending" },
  questions: [{ id: "item", header: "Mode", prompt: "Which mode?", multiSelect: false,
    allowsFreeform: true, options: [] }],
};
const node = (id: string) => renderer!.root.findAll(value => value.props.testID === id)[0]!;

for (const action of ["submit", "cancel"] as const) {
  test.each(["unmount", "replace task", "read-only", "responding", "reconnect"])(
    `a queued ordinary-question ${action} cannot outlive %s`, async transition => {
      const original = vi.fn();
      const replacement = vi.fn();
      const card = (interaction = question, operation = original, disabled = false) =>
        <QuestionCard interaction={interaction} onSubmit={operation} onCancel={operation} disabled={disabled} />;
      await act(async () => { renderer = create(card()); });
      await act(async () => renderer!.root.findByType("input").props.onChangeText("original draft"));
      const queuedPress = node(`question-${action}`).props.onPress;
      if (transition === "unmount") {
        await act(async () => renderer!.unmount());
        renderer = undefined;
      } else if (transition === "replace task") {
        await act(async () => renderer!.update(card({ ...question,
          owner: { ...question.owner, threadId: "replacement-thread" } }, replacement)));
      } else if (transition === "responding") {
        await act(async () => renderer!.update(card({ ...question, responding: true })));
      } else {
        await act(async () => renderer!.update(card(question, original, true)));
        if (transition === "reconnect") await act(async () => renderer!.update(card()));
      }
      // The original background task can remain answerable after its UI leaves.
      act(() => { queuedPress(); });
      expect(original).not.toHaveBeenCalled();
      expect(replacement).not.toHaveBeenCalled();
      if (transition === "read-only" || transition === "responding") {
        act(() => { node(`question-${action}`).props.onPress(); });
        expect(original).not.toHaveBeenCalled();
      }
      if (transition === "replace task" || transition === "reconnect") {
        if (transition === "reconnect")
          expect(renderer!.root.findByType("input").props.value).toBe("original draft");
        await act(async () => renderer!.root.findByType("input").props.onChangeText("current draft"));
        act(() => { node(`question-${action}`).props.onPress(); });
        expect(transition === "replace task" ? replacement : original).toHaveBeenCalledTimes(1);
      }
    },
  );
}

test("ordinary-question draft and current actions survive StrictMode and same-owner refresh", async () => {
  const submit = vi.fn();
  const card = (interaction = question) => <StrictMode><QuestionCard interaction={interaction}
    onSubmit={submit} onCancel={() => {}} /></StrictMode>;
  await act(async () => { renderer = create(card()); });
  await act(async () => renderer!.root.findByType("input").props.onChangeText("retained draft"));
  await act(async () => renderer!.update(card(structuredClone(question))));
  expect(renderer!.root.findByType("input").props.value).toBe("retained draft");
  act(() => { node("question-submit").props.onPress(); });
  expect(submit).toHaveBeenCalledExactlyOnceWith({ item: ["retained draft"] });
});

test.each(["replace task", "read-only", "reconnect", "responding"])(
  "queued ordinary-question field events cannot overwrite the current draft after %s", async transition => {
    const submit = vi.fn();
    const original = { ...question, questions: [{ ...question.questions[0], multiSelect: true,
      options: [{ value: "fast", label: "Fast" }] }] };
    const card = (interaction = original, disabled = false) => <QuestionCard interaction={interaction}
      disabled={disabled} onSubmit={submit} onCancel={() => {}} />;
    await act(async () => { renderer = create(card()); });
    const queuedToggle = node("question-option-item-fast").props.onPress;
    const queuedText = renderer!.root.findByType("input").props.onChangeText;
    let current = original;
    if (transition === "replace task") {
      current = { ...original, owner: { ...original.owner, threadId: "replacement-thread" } };
      await act(async () => renderer!.update(card(current)));
    } else if (transition === "responding") {
      await act(async () => renderer!.update(card({ ...original, responding: true })));
      await act(async () => renderer!.update(card()));
    } else if (transition === "reconnect") {
      await act(async () => renderer!.update(card(original, true)));
      await act(async () => renderer!.update(card()));
    }
    await act(async () => node("question-option-item-fast").props.onPress());
    await act(async () => renderer!.root.findByType("input").props.onChangeText(" current draft "));
    if (transition === "read-only") await act(async () => renderer!.update(card(original, true)));
    // Native events can retain callbacks from the departed request/connection.
    await act(async () => { queuedToggle(); queuedText("obsolete draft"); });
    expect.soft(node("question-option-item-fast").props.accessibilityState.checked).toBe(true);
    expect.soft(renderer!.root.findByType("input").props.value).toBe(" current draft ");
    expect(submit).not.toHaveBeenCalled();
    if (transition === "read-only") await act(async () => renderer!.update(card()));
    act(() => { node("question-submit").props.onPress(); });
    expect(submit).toHaveBeenCalledExactlyOnceWith({ item: ["fast", " current draft "] });
  },
);
