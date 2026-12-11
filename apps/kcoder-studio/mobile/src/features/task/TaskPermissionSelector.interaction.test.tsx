import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, expect, test, vi } from "vitest";
import type { TaskRuntime } from "@/runtime/task-runtime";
import type { TaskSnapshot } from "@/runtime/task-runtime/types";
import { TASK_PERMISSION_MODES } from "@/protocol/task-permission-mode";
import { initLocale } from "@/i18n";
import { TaskPermissionSelector, TaskPermissionSheet } from "./TaskPermissionSelector";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const appState = vi.hoisted(() => ({ listener: undefined as ((state: string) => void) | undefined }));
vi.mock("@/i18n/use-locale", () => ({ useLocale: () => "en" }));
vi.mock("@/components/use-modal-focus-trap", () => ({ useModalFocusTrap: () => null }));
vi.mock("./taskStyles", () => ({ useTaskAppearance: () => ({
  styles: new Proxy({}, { get: () => ({}) }), colors: { text: "#fff", textMuted: "#aaa", textDim: "#888" },
}) }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock("react-native", async importOriginal => ({
  ...await importOriginal<typeof import("react-native")>(),
  AppState: { addEventListener: (_kind: string, listener: (state: string) => void) => {
    appState.listener = listener;
    return { remove() { if (appState.listener === listener) appState.listener = undefined; } };
  } },
  Modal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => visible ? <>{children}</> : null,
  useWindowDimensions: () => ({ width: 320, height: 720, scale: 1, fontScale: 1 }),
}));
vi.mock("lucide-react-native", () => Object.fromEntries(
  ["Check", "FilePenLine", "Flame", "ScanSearch", "ServerCog", "Shield", "ShieldOff", "ShieldQuestion", "ShieldX", "X"]
    .map(name => [name, () => null]),
));

const idle = { threadId: "task-one", activeTurnId: null, connected: true, running: false,
  continuationPending: null, interaction: null, configurationReady: true } as TaskSnapshot;
function target(threadId = "task-one") {
  let snapshot = { ...idle, threadId };
  const runtime = { isDisposed: () => false, supportsTurnPermissions: () => true,
    getSnapshot: () => snapshot, setPermissionMode: vi.fn() };
  return { task: runtime as unknown as TaskRuntime, setPermissionMode: runtime.setPermissionMode,
    get snapshot() { return snapshot; },
    update(patch: Partial<TaskSnapshot>) { snapshot = { ...snapshot, ...patch }; } };
}
type Target = ReturnType<typeof target>;
type Props = Parameters<typeof TaskPermissionSelector>[0];
const tree = (value: Target, extra: Partial<Props> = {}) =>
  <TaskPermissionSelector task={value.task} snapshot={value.snapshot} demo={false} {...extra} />;
async function mount(value: Target, extra: Partial<Props> = {}) {
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(tree(value, extra)); });
  return renderer;
}
const node = (renderer: ReactTestRenderer, testID: string) => renderer.root.findAll(
  item => item.props.testID === testID && typeof item.props.onPress === "function",
)[0];
const sheet = (renderer: ReactTestRenderer) => renderer.root.findByType(TaskPermissionSheet).props;
const press = async (renderer: ReactTestRenderer, testID: string) =>
  act(async () => { node(renderer, testID).props.onPress(); });

beforeEach(() => { initLocale("en"); appState.listener = undefined; });

test("demo opens a read-only preview and even forced option callbacks never mutate a task", async () => {
  const value = target(), events: string[] = [];
  const onOpenChange = vi.fn((visible: boolean) => events.push(visible ? "open" : "close"));
  const renderer = await mount(value, { demo: true, onOpenChange, onTriggerPressIn: () => events.push("press-in") });
  const trigger = node(renderer, "composer-permission-selector");
  expect(trigger.props.accessibilityLabel).toContain("read-only preview");
  await act(async () => { trigger.props.onPressIn(); trigger.props.onPress(); });
  expect(events.slice(0, 2)).toEqual(["press-in", "open"]);
  expect(sheet(renderer)).toMatchObject({ visible: true, supported: true, canChange: false, demo: true });
  const select = sheet(renderer).onSelect;
  for (const mode of TASK_PERMISSION_MODES) expect(node(renderer, "permission-mode-" + mode).props.disabled).toBe(true);
  await act(async () => { for (const mode of TASK_PERMISSION_MODES) select(mode); });
  expect(value.setPermissionMode).not.toHaveBeenCalled();
  expect(onOpenChange).toHaveBeenLastCalledWith(false);
  await act(async () => renderer.unmount());
});

test("a consumed offline menu request does not reopen on reconnect or a new target", async () => {
  const value = target(); value.update({ connected: false });
  const request = {};
  const renderer = await mount(value, { openRequest: request, hideTrigger: true });
  value.update({ connected: true });
  await act(async () => renderer.update(tree(value, { openRequest: request, hideTrigger: true })));
  expect(sheet(renderer).visible).toBe(false);
  const fresh = {};
  await act(async () => renderer.update(tree(value, { openRequest: fresh, hideTrigger: true })));
  expect(sheet(renderer).visible).toBe(true);
  const other = target("task-two");
  await act(async () => renderer.update(tree(other, { openRequest: fresh, hideTrigger: true })));
  expect(sheet(renderer).visible).toBe(false);
  expect(value.setPermissionMode).not.toHaveBeenCalled();
  expect(other.setPermissionMode).not.toHaveBeenCalled();
  await act(async () => renderer.unmount());
});

test.each([false, true])("an old permission choice cannot change a reopened task (task changed: %s)", async changed => {
  const first = target(), second = changed ? target("task-two") : first;
  const renderer = await mount(first);
  await press(renderer, "composer-permission-selector");
  const oldSelect = sheet(renderer).onSelect;
  await press(renderer, "permission-mode-close");
  await act(async () => renderer.update(tree(second)));
  await press(renderer, "composer-permission-selector");
  await act(async () => oldSelect("yolo"));
  expect(first.setPermissionMode).not.toHaveBeenCalled();
  expect(second.setPermissionMode).not.toHaveBeenCalled();
  expect(sheet(renderer).visible).toBe(true);
  await act(async () => renderer.unmount());
});

test.each([false, true])("an old close event cannot dismiss a reopened permission sheet (task changed: %s)", async changed => {
  const first = target(), second = changed ? target("task-two") : first;
  const renderer = await mount(first);
  await press(renderer, "composer-permission-selector");
  const oldClose = sheet(renderer).onClose;
  await act(async () => oldClose());
  await act(async () => renderer.update(tree(second)));
  await press(renderer, "composer-permission-selector");
  await act(async () => oldClose());
  expect(sheet(renderer).visible).toBe(true);
  await act(async () => renderer.unmount());
});

test("an old trigger cannot open permissions on another task", async () => {
  const first = target(), second = target("task-two");
  const renderer = await mount(first);
  const oldOpen = node(renderer, "composer-permission-selector").props.onPress;
  await act(async () => renderer.update(tree(second)));
  await act(async () => oldOpen());
  expect(sheet(renderer).visible).toBe(false);
  await press(renderer, "composer-permission-selector");
  await press(renderer, "permission-mode-ask");
  expect(first.setPermissionMode).not.toHaveBeenCalled();
  expect(second.setPermissionMode).toHaveBeenCalledExactlyOnceWith("ask");
  await act(async () => renderer.unmount());
});

test("an old trigger cannot queue a permission sheet for a route that lost focus", async () => {
  const value = target(), renderer = await mount(value);
  const oldOpen = node(renderer, "composer-permission-selector").props.onPress;
  await act(async () => renderer.update(tree(value, { scopeActive: false })));
  await act(async () => oldOpen());
  await act(async () => renderer.update(tree(value)));
  expect(sheet(renderer).visible).toBe(false);
  await act(async () => renderer.unmount());
});

test("unmounted permission actions cannot change a retained task or emit presentation callbacks", async () => {
  const value = target(), onOpenChange = vi.fn();
  const renderer = await mount(value, { onOpenChange });
  const oldOpen = node(renderer, "composer-permission-selector").props.onPress;
  await press(renderer, "composer-permission-selector");
  const { onSelect, onClose } = sheet(renderer);
  const oldBackgroundEvent = appState.listener!;
  await act(async () => renderer.unmount());
  await act(async () => { onSelect("yolo"); onClose(); oldOpen(); oldBackgroundEvent("background"); });
  expect(value.setPermissionMode).not.toHaveBeenCalled();
  expect(onOpenChange.mock.calls).toEqual([[true]]);
});

test("StrictMode preserves an initial menu request and a valid current choice", async () => {
  const value = target(), request = {};
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<React.StrictMode>{tree(value, { openRequest: request })}</React.StrictMode>); });
  expect(sheet(renderer).visible).toBe(true);
  await press(renderer, "permission-mode-ask");
  expect(value.setPermissionMode).toHaveBeenCalledExactlyOnceWith("ask");
  expect(sheet(renderer).visible).toBe(false);
  await act(async () => renderer.unmount());
});

test.each(["running", "thread"])("opening checks the live %s state before React receives its snapshot", async change => {
  const value = target(), renderer = await mount(value);
  value.update(change === "running" ? { running: true } : { threadId: "replacement-task" });
  await press(renderer, "composer-permission-selector");
  expect(sheet(renderer).visible).toBe(false);
  expect(value.setPermissionMode).not.toHaveBeenCalled();
  await act(async () => renderer.unmount());
});

test("a live thread change blocks an old permission choice before the next React render", async () => {
  const value = target(), renderer = await mount(value);
  await press(renderer, "composer-permission-selector");
  value.update({ threadId: "replacement-task" });
  await press(renderer, "permission-mode-yolo");
  expect(value.setPermissionMode).not.toHaveBeenCalled();
  expect(sheet(renderer).visible).toBe(false);
  await act(async () => renderer.unmount());
});

test("a turn starting after opening retains wait guidance and rejects permission mutation", async () => {
  const value = target(), renderer = await mount(value);
  await press(renderer, "composer-permission-selector");
  value.update({ running: true });
  await press(renderer, "permission-mode-yolo");
  expect(value.setPermissionMode).not.toHaveBeenCalled();
  expect(sheet(renderer).error).toContain("Wait until the current turn");
  await act(async () => renderer.unmount());
});
