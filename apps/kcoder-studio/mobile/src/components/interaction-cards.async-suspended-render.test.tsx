import React, { Suspense, startTransition, useState } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AsyncQuestionRecord, QuestionInteraction } from "@/runtime/task-runtime/types";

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
import { AsyncQuestionCard, QuestionCard } from "./interaction-cards";

let renderer: ReactTestRenderer | undefined;
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });
afterEach(async () => { if (renderer) await act(async () => renderer!.unmount()); renderer = undefined; });

const question: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "original-thread",
  sourceTurnId: "turn", toolCallId: "tool", revision: 1, createdAtMs: 1, status: "pending",
  questions: [{ id: "item", header: "Note", question: "Any details?", multiSelect: false, options: [] }],
};
const node = (id: string) => renderer!.root.findAll(value => value.props.testID === id)[0]!;

test.each(["submit", "cancel", "continue-delivery"] as const)(
  "an uncommitted busy render cannot revoke the visible async %s button", async action => {
    const operation = vi.fn(async (_input: unknown) => {});
    const record: AsyncQuestionRecord = action === "continue-delivery"
      ? { ...question, revision: 2, status: "queued", answer: {
          submissionId: "saved", acceptedAtMs: 2, answers: { item: { text: "saved answer" } },
        } }
      : question;
    const waiting = new Promise<void>(() => {});
    let setBusy!: (value: boolean) => void;
    const rendered = vi.fn();
    function PendingSibling({ busy }: { busy: boolean }) {
      if (busy) { rendered(); throw waiting; }
      return null;
    }
    function Screen() {
      const [busy, update] = useState(false);
      setBusy = update;
      return <Suspense fallback={<span>Loading</span>}>
        <AsyncQuestionCard question={record} busy={busy} onAnswer={operation}
          onCancel={operation} onRefresh={() => undefined} />
        <PendingSibling busy={busy} />
      </Suspense>;
    }
    await act(async () => { renderer = create(<Screen />); });
    if (action === "submit")
      await act(async () => renderer!.root.findByType("input").props.onChangeText("original draft"));
    const press = node(`async-question-${action}-question`).props.onPress;
    await act(async () => { startTransition(() => setBusy(true)); });
    expect(rendered).toHaveBeenCalled();
    // The transition did render, but Suspense retains the committed, enabled card.
    expect(node(`async-question-${action}-question`).props.disabled).toBe(false);
    await act(async () => { press(); });
    expect(operation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      questionId: record.questionId, expectedRevision: record.revision,
      ...(action === "cancel" ? {} : { answers: { item: expect.objectContaining({
        text: action === "submit" ? "original draft" : "saved answer",
      }) } }),
    }));
  },
);

const interaction: QuestionInteraction = {
  kind: "question", requestId: 500, questionId: "question",
  owner: { profileId: "profile", profileAuthorizationScopeKey: "scope", serverId: "target",
    appServerId: "server", serverConfigIdentity: "configuration", threadId: "original-thread",
    turnId: "turn", appServerEpoch: "epoch", runtimeInstanceNonce: 1,
    profileActivationEpoch: 1, originClientGeneration: 1, status: "pending" },
  questions: [{ id: "item", header: "Mode", prompt: "Which mode?", multiSelect: false,
    allowsFreeform: true, options: [{ label: "Fast", value: "fast" }] }],
};

for (const reason of ["disabled", "responding"] as const) {
  test.each(["submit", "cancel", "select", "type"] as const)(
    `an uncommitted ${reason} render preserves the visible ordinary-question %s action`, async action => {
      const submit = vi.fn();
      const cancel = vi.fn();
      const waiting = new Promise<void>(() => {});
      let setBusy!: (value: boolean) => void;
      const suspended = vi.fn();
      function PendingSibling({ busy }: { busy: boolean }) {
        if (busy) { suspended(); throw waiting; }
        return null;
      }
      function Screen() {
        const [busy, update] = useState(false);
        setBusy = update;
        return <Suspense fallback={<span>Loading</span>}>
          <QuestionCard interaction={reason === "responding" ? { ...interaction, responding: busy } : interaction}
            disabled={reason === "disabled" && busy} onSubmit={submit} onCancel={cancel} />
          <PendingSibling busy={busy} />
        </Suspense>;
      }
      await act(async () => { renderer = create(<Screen />); });
      if (action === "submit")
        await act(async () => renderer!.root.findByType("input").props.onChangeText("original draft"));
      const event = action === "type" ? renderer!.root.findByType("input").props.onChangeText
        : node(action === "select" ? "question-option-item-fast" : `question-${action}`).props.onPress;
      await act(async () => { startTransition(() => setBusy(true)); });
      expect(suspended).toHaveBeenCalled();
      expect(node("question-cancel").props.disabled).toBeFalsy();
      expect(renderer!.root.findByType("input").props.editable).toBe(true);
      await act(async () => { event("current draft"); });
      if (action === "submit") expect(submit).toHaveBeenCalledExactlyOnceWith({ item: ["original draft"] });
      if (action === "cancel") expect(cancel).toHaveBeenCalledExactlyOnceWith();
      if (action === "select") {
        expect(node("question-option-item-fast").props.accessibilityState.checked).toBe(true);
        await act(async () => node("question-submit").props.onPress());
        expect(submit).toHaveBeenCalledExactlyOnceWith({ item: ["fast"] });
      }
      if (action === "type") {
        expect(renderer!.root.findByType("input").props.value).toBe("current draft");
        await act(async () => node("question-submit").props.onPress());
        expect(submit).toHaveBeenCalledExactlyOnceWith({ item: ["current draft"] });
      }
    },
  );
}
