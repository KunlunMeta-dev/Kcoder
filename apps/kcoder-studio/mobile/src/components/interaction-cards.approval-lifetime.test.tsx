import React, { StrictMode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ApprovalInteraction } from "@/runtime/task-runtime/types";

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
import { ApprovalCard } from "./interaction-cards";

let renderer: ReactTestRenderer | undefined;
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });
afterEach(async () => { if (renderer) await act(async () => renderer!.unmount()); renderer = undefined; });

const interaction: ApprovalInteraction = {
  kind: "approval", requestId: 7, approvalId: "approval-7", reason: "Ask before continuing",
  action: { type: "tool", name: "AskUserQuestionAsync", input: {
    questions: [{ header: "Decision", question: "Continue?", options: [] }],
  } },
  owner: { profileId: "profile", profileAuthorizationScopeKey: "scope", serverId: "server",
    appServerId: "app-server", serverConfigIdentity: "config", threadId: "thread", turnId: "turn",
    appServerEpoch: "epoch", runtimeInstanceNonce: 1, profileActivationEpoch: 1,
    originClientGeneration: 1, status: "pending" },
};
const node = (id: string) => renderer!.root.findAll(value => value.props.testID === id)[0]!;

test.each(["accept", "accept-session", "decline", "cancel"])(
  "a queued approval %s cannot respond during the card's unmount commit", async action => {
    const respond = vi.fn();
    let queued!: () => void;
    function Host({ visible }: { visible: boolean }) {
      React.useLayoutEffect(() => { if (!visible) queued(); }, [visible]);
      return visible ? <ApprovalCard interaction={interaction} onRespond={respond} /> : null;
    }
    await act(async () => { renderer = create(<Host visible />); });
    queued = node(`approval-${action}`).props.onPress;
    await act(async () => { renderer!.update(<Host visible={false} />); });
    expect(respond).not.toHaveBeenCalled();
  },
);

test("a busy interval retires queued approval input without disabling the recovered card", async () => {
  const respond = vi.fn();
  const card = (responding = false) => <ApprovalCard interaction={{ ...interaction, responding }} onRespond={respond} />;
  await act(async () => { renderer = create(card()); });
  const queued = node("approval-accept").props.onPress;
  await act(async () => { renderer!.update(card(true)); });
  await act(async () => { node("approval-accept").props.onPress(); });
  await act(async () => { renderer!.update(card()); });
  await act(async () => { queued(); });
  expect(respond).not.toHaveBeenCalled();
  await act(async () => { node("approval-accept").props.onPress(); });
  expect(respond).toHaveBeenCalledExactlyOnceWith("accept");
});

test("the current approval remains actionable after StrictMode effect replay", async () => {
  const respond = vi.fn();
  await act(async () => { renderer = create(<StrictMode><ApprovalCard interaction={interaction} onRespond={respond} /></StrictMode>); });
  await act(async () => { node("approval-cancel").props.onPress(); });
  expect(respond).toHaveBeenCalledExactlyOnceWith("cancel");
});

test("replacing the original task retires its approval callback", async () => {
  const original = vi.fn(), replacement = vi.fn();
  await act(async () => { renderer = create(<ApprovalCard interaction={interaction} onRespond={original} />); });
  const queued = node("approval-accept").props.onPress;
  const next = { ...interaction, owner: { ...interaction.owner, threadId: "replacement" } };
  await act(async () => { renderer!.update(<ApprovalCard interaction={next} onRespond={replacement} />); });
  await act(async () => { queued(); });
  expect(original).not.toHaveBeenCalled();
  expect(replacement).not.toHaveBeenCalled();
  await act(async () => { node("approval-accept").props.onPress(); });
  expect(replacement).toHaveBeenCalledExactlyOnceWith("accept");
});
