import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, expect, test, vi } from "vitest";
import { initLocale } from "@/i18n";
import { MobileRpcError } from "@/gateway/rpc";
import { LiveTaskExpertSelector, TaskExpertSelector, type TaskExpertSelectorProps } from "./TaskExpertSelector";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("react-native", async importOriginal => {
  const actual = await importOriginal<typeof import("react-native")>();
  return {
    ...actual,
    AppState: { addEventListener: () => ({ remove() {} }) },
    Modal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => visible ? <>{children}</> : null,
    TextInput: "TextInput",
  };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock("@/components/use-modal-focus-trap", () => ({ useModalFocusTrap: () => null }));
vi.mock("./taskStyles", () => ({ useTaskAppearance: () => ({ styles: new Proxy({}, { get: () => ({}) }), colors: { text: "#fff", textMuted: "#aaa", textDim: "#888" } }) }));
vi.mock("lucide-react-native", () => Object.fromEntries(["Check", "ChevronLeft", "GraduationCap", "Search", "X"].map(name => [name, () => null])));

const choice = {
  reference: { id: "expert-private-id", version: "2.4", definitionSha256: "a".repeat(64) },
  title: "Research guide · 2.4",
};
const directoryPage = { items: [{ id: "expert-private-id", title: "Research guide" }], nextCursor: null };
const versionPage = { items: [choice], nextCursor: null };
const button = (renderer: ReactTestRenderer, testID: string) => renderer.root.findAll(
  node => node.props.testID === testID && typeof node.props.onPress === "function",
)[0];

function props(overrides: Partial<TaskExpertSelectorProps> = {}): TaskExpertSelectorProps {
  return {
    owner: {},
    selection: null,
    disabled: false,
    loadExperts: vi.fn(async (_cursor: string | null, _signal: AbortSignal) => directoryPage),
    loadVersions: vi.fn(async (_expertId: string, _cursor: string | null, _signal: AbortSignal) => versionPage),
    onSelect: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => initLocale("en"));

test.each(['version', 'back', 'search', 'directory', 'retry', 'more'])("an old %s action cannot affect another expert page in the same picker", async action => {
  const other = { ...choice, reference: { ...choice.reference, id: 'other-expert' }, title: 'Other guide · 2.4' };
  const initial = props({
    loadExperts: vi.fn(async () => ({ items: [...directoryPage.items, { id: 'other-expert', title: 'Other guide' }], nextCursor: null })),
    loadVersions: vi.fn(async (id: string) => {
      if (action === 'retry' && id === choice.reference.id) throw new Error('First expert versions failed');
      return { items: [id === choice.reference.id ? choice : other], nextCursor: action === 'more' ? 'page-2' : null };
    }),
  });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...initial} />); });
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  const oldDirectoryClick = button(renderer, 'composer-expert-item-0').props.onPress;
  await act(async () => oldDirectoryClick());
  const rendererEdit = renderer.root.findByProps({ testID: 'composer-expert-search' }).props.onChangeText;
  const staleAction = action === 'directory' ? oldDirectoryClick
    : action === 'search' ? () => rendererEdit('obsolete query')
    : button(renderer, action === 'back' ? 'composer-expert-back' : action === 'retry' ? 'composer-expert-retry-list'
      : action === 'more' ? 'composer-expert-load-more-versions' : 'composer-expert-option-0').props.onPress;
  await act(async () => button(renderer, 'composer-expert-back').props.onPress());
  await act(async () => button(renderer, 'composer-expert-item-1').props.onPress());
  await act(async () => renderer.root.findByProps({ testID: 'composer-expert-search' }).props.onChangeText('Other'));
  await act(async () => staleAction());
  expect(initial.onSelect).not.toHaveBeenCalled();
  expect(initial.loadVersions).toHaveBeenCalledTimes(2);
  expect(button(renderer, 'composer-expert-option-0')?.props.accessibilityLabel).toBe('Other guide · 2.4');
  expect(renderer.root.findByProps({ testID: 'composer-expert-search' }).props.value).toBe('Other');
  expect(renderer.root.findAllByProps({ testID: 'composer-expert-load-error' })).toHaveLength(0);
  if (action === 'more') {
    await act(async () => button(renderer, 'composer-expert-load-more-versions').props.onPress());
    expect(initial.loadVersions).toHaveBeenLastCalledWith('other-expert', 'page-2', expect.any(AbortSignal));
  }
  await act(async () => renderer.unmount());
});

test("reopening the same expert page invalidates an earlier version action", async () => {
  const initial = props();
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...initial} />); });
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  await act(async () => button(renderer, 'composer-expert-item-0').props.onPress());
  const staleSelect = button(renderer, 'composer-expert-option-0').props.onPress;
  await act(async () => button(renderer, 'composer-expert-back').props.onPress());
  await act(async () => button(renderer, 'composer-expert-item-0').props.onPress());
  await act(async () => staleSelect());
  expect(initial.onSelect).not.toHaveBeenCalled();
  expect(button(renderer, 'composer-expert-option-0')).toBeDefined();
  await act(async () => renderer.unmount());
});

test("leaving an expert page cancels its read without overwriting the next page", async () => {
  let resolveOld!: (value: typeof versionPage) => void;
  const other = { ...choice, reference: { ...choice.reference, id: 'other-expert' }, title: 'Other guide · 2.4' };
  const loadVersions = vi.fn().mockImplementationOnce(() => new Promise<typeof versionPage>(resolve => { resolveOld = resolve; }))
    .mockResolvedValue({ items: [other], nextCursor: null });
  const initial = props({ loadVersions,
    loadExperts: vi.fn(async () => ({ items: [...directoryPage.items, { id: 'other-expert', title: 'Other guide' }], nextCursor: null })) });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...initial} />); });
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  await act(async () => button(renderer, 'composer-expert-item-0').props.onPress());
  const oldSignal = loadVersions.mock.calls[0][2] as AbortSignal;
  await act(async () => button(renderer, 'composer-expert-back').props.onPress());
  expect(oldSignal.aborted).toBe(true);
  await act(async () => button(renderer, 'composer-expert-item-1').props.onPress());
  await act(async () => resolveOld(versionPage));
  expect(button(renderer, 'composer-expert-option-0').props.accessibilityLabel).toBe('Other guide · 2.4');
  expect(renderer.root.findAllByProps({ testID: 'composer-expert-loading' })).toHaveLength(0);
  await act(async () => renderer.unmount());
});

test("a selection completed after unmount cannot close a replacement picker", async () => {
  let finish!: () => void;
  const onOpenChange = vi.fn();
  const initial = props({ selection: choice, onOpenChange,
    onSelect: vi.fn(() => new Promise<void>(resolve => { finish = resolve; })) });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...initial} />); });
  const staleOpen = button(renderer, 'composer-expert-selector').props.onPress;
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  await act(async () => button(renderer, 'composer-expert-none').props.onPress());
  await act(async () => renderer.unmount());
  await act(async () => finish());
  await act(async () => staleOpen());
  expect(initial.onSelect).toHaveBeenCalledTimes(1);
  expect(onOpenChange.mock.calls).toEqual([[true]]);
});

test("StrictMode effect replay preserves an initially requested picker", async () => {
  const initial = props({ openRequest: {}, onOpenChange: vi.fn() });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<React.StrictMode><TaskExpertSelector {...initial} /></React.StrictMode>); });
  expect(initial.loadExperts).toHaveBeenCalledTimes(1);
  expect(button(renderer, 'composer-expert-item-0')).toBeDefined();
  await act(async () => renderer.root.findByProps({ testID: 'composer-expert-search' }).props.onChangeText('Research'));
  expect(renderer.root.findByProps({ testID: 'composer-expert-search' }).props.value).toBe('Research');
  await act(async () => button(renderer, 'composer-expert-close').props.onPress());
  expect(initial.onOpenChange).toHaveBeenLastCalledWith(false);
  await act(async () => renderer.unmount());
});

test.each([false, true])("a queued search edit cannot replace the reopened picker's query (target changed: %s)", async changedTarget => {
  const initial = props();
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...initial} />); });
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  const staleEdit = renderer.root.findByProps({ testID: 'composer-expert-search' }).props.onChangeText;
  await act(async () => button(renderer, 'composer-expert-close').props.onPress());
  await act(async () => renderer.update(<TaskExpertSelector {...initial} owner={changedTarget ? {} : initial.owner} />));
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  await act(async () => renderer.root.findByProps({ testID: 'composer-expert-search' }).props.onChangeText('current query'));
  await act(async () => staleEdit('obsolete query'));
  expect(renderer.root.findByProps({ testID: 'composer-expert-search' }).props.value).toBe('current query');
  await act(async () => renderer.unmount());
});

test.each([false, true])("late directory results cannot replace the reopened target's list (target changed: %s)", async changedTarget => {
  let resolveOld!: (page: typeof directoryPage) => void;
  const loadExperts = vi.fn().mockImplementationOnce(() => new Promise<typeof directoryPage>(resolve => { resolveOld = resolve; }))
    .mockResolvedValue({ items: [{ id: 'new-expert', title: 'Current directory' }], nextCursor: null });
  const initial = props({ loadExperts });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...initial} />); });
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  const oldSignal = loadExperts.mock.calls[0][1] as AbortSignal;
  await act(async () => button(renderer, 'composer-expert-close').props.onPress());
  expect(oldSignal.aborted).toBe(true);
  await act(async () => renderer.update(<TaskExpertSelector {...initial} owner={changedTarget ? {} : initial.owner} />));
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  await act(async () => resolveOld(directoryPage));
  expect(button(renderer, 'composer-expert-item-0').props.accessibilityLabel).toBe('Current directory');
  expect(JSON.stringify(renderer.toJSON())).not.toContain('Research guide');
  await act(async () => renderer.unmount());
});

test.each([false, true])("a queued clear action cannot mutate a reopened picker (target changed: %s)", async changedTarget => {
  const initial = props({ selection: choice });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...initial} />); });
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  const staleClear = button(renderer, 'composer-expert-none').props.onPress;
  await act(async () => button(renderer, 'composer-expert-close').props.onPress());
  const next = changedTarget ? { ...initial, owner: {}, onSelect: vi.fn() } : initial;
  await act(async () => renderer.update(<TaskExpertSelector {...next} />));
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  await act(async () => staleClear());
  expect(initial.onSelect).not.toHaveBeenCalled();
  expect(next.onSelect).not.toHaveBeenCalled();
  expect(button(renderer, 'composer-expert-close')).toBeDefined();
  await act(async () => renderer.unmount());
});

test.each([false, true])("an old close event cannot dismiss a reopened picker (target changed: %s)", async changedTarget => {
  const initial = props();
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...initial} />); });
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  const staleClose = button(renderer, 'composer-expert-close').props.onPress;
  await act(async () => staleClose());
  await act(async () => renderer.update(<TaskExpertSelector {...initial} owner={changedTarget ? {} : initial.owner} />));
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  await act(async () => staleClose());
  expect(button(renderer, 'composer-expert-close')).toBeDefined();
  await act(async () => renderer.unmount());
});

test("a queued expert-directory action cannot load the previous target's versions", async () => {
  const initial = props();
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...initial} />); });
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  const staleOpen = button(renderer, 'composer-expert-item-0').props.onPress;
  const next = { ...initial, owner: {}, loadVersions: vi.fn(async () => versionPage) };
  await act(async () => renderer.update(<TaskExpertSelector {...next} />));
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  await act(async () => staleOpen());
  expect(initial.loadVersions).not.toHaveBeenCalled();
  expect(next.loadVersions).not.toHaveBeenCalled();
  expect(button(renderer, 'composer-expert-back')).toBeUndefined();
  await act(async () => renderer.unmount());
});

test("a dismissed current-read retry cannot overwrite a reopened selector or its newer retry", async () => {
  let rejectOld!: (reason: Error) => void, resolveNew!: () => void;
  const onRetryCurrent = vi.fn()
    .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectOld = reject; }))
    .mockImplementationOnce(() => new Promise<void>(resolve => { resolveNew = resolve; }));
  const initial = props({ selection: undefined, availability: 'error', onRetryCurrent });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...initial} />); });
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  await act(async () => {
    const press = button(renderer, 'composer-expert-retry-current').props.onPress;
    press(); press();
  });
  expect(onRetryCurrent).toHaveBeenCalledTimes(1);
  await act(async () => button(renderer, 'composer-expert-close').props.onPress());
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  expect(button(renderer, 'composer-expert-retry-current').props.disabled).toBe(false);
  await act(async () => button(renderer, 'composer-expert-retry-current').props.onPress());
  await act(async () => rejectOld(new Error('old request failed')));
  expect(renderer.root.findAllByProps({ testID: 'composer-expert-selection-error' })).toHaveLength(0);
  expect(button(renderer, 'composer-expert-retry-current').props.disabled).toBe(true);
  await act(async () => resolveNew());
  expect(button(renderer, 'composer-expert-retry-current').props.disabled).toBe(false);
  await act(async () => renderer.unmount());
});

test("a queued retry action from the previous target cannot call its callback in the new picker", async () => {
  const oldRetry = vi.fn();
  const initial = props({ selection: undefined, availability: 'error', onRetryCurrent: oldRetry });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...initial} />); });
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  const stalePress = button(renderer, 'composer-expert-retry-current').props.onPress;
  const next = { ...initial, owner: {}, onRetryCurrent: vi.fn() };
  await act(async () => renderer.update(<TaskExpertSelector {...next} />));
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  await act(async () => stalePress());
  expect(oldRetry).not.toHaveBeenCalled();
  expect(next.onRetryCurrent).not.toHaveBeenCalled();
  await act(async () => renderer.unmount());
});

test("current expert retry hides internal failures and clears stale feedback after recovery", async () => {
  const onRetryCurrent = vi.fn().mockRejectedValueOnce(new Error('RPC internal token=fixture-only')).mockResolvedValue(undefined);
  const initial = props({ selection: undefined, availability: 'error', onRetryCurrent });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...initial} />); });
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  await act(async () => button(renderer, 'composer-expert-retry-current').props.onPress());
  expect(renderer.root.findByProps({ testID: 'composer-expert-selection-error' }).props.children)
    .toBe("Couldn't confirm the current expert selection. Retry the check before changing it.");
  expect(JSON.stringify(renderer.toJSON())).not.toContain('fixture-only');
  await act(async () => button(renderer, 'composer-expert-retry-current').props.onPress());
  await act(async () => renderer.update(<TaskExpertSelector {...initial} selection={null} availability="ready" />));
  expect(renderer.root.findAllByProps({ testID: 'composer-expert-selection-error' })).toHaveLength(0);
  expect(renderer.root.findAllByProps({ testID: 'composer-expert-current-error' })).toHaveLength(0);
  expect(button(renderer, 'composer-expert-none').props.disabled).toBe(false);
  await act(async () => renderer.unmount());
});

test('a failed expert search shows retry guidance without claiming that no results exist', async () => {
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...props({ loadExperts: vi.fn(async () => { throw new Error('RPC unavailable'); }) })} />); });
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  await act(async () => renderer.root.findByProps({ testID: 'composer-expert-search' }).props.onChangeText('missing'));
  expect(renderer.root.findAllByProps({ testID: 'composer-expert-load-error' }).length).toBeGreaterThan(0);
  expect(renderer.root.findAllByProps({ testID: 'composer-expert-search-empty' })).toHaveLength(0);
  expect(button(renderer, 'composer-expert-retry-list')).toBeDefined();
  await act(async () => renderer.unmount());
});

test.each([
  ['TypeError: internal target https://example.invalid/rpc?token=fixture-secret', "Couldn't change the expert for the next turn."],
  ['The expert changed elsewhere. The current saved selection is shown.', 'The expert changed elsewhere. The current saved selection is shown.'],
])('selection failures keep semantic guidance and hide raw implementation details: %s', async (message, expected) => {
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...props({ selection: choice,
    onSelect: vi.fn(async () => { throw new Error(message); }) })} />); });
  await act(async () => button(renderer, 'composer-expert-selector').props.onPress());
  await act(async () => button(renderer, 'composer-expert-none').props.onPress());
  expect(renderer.root.findByProps({ testID: 'composer-expert-selection-error' }).props.children).toBe(expected);
  expect(JSON.stringify(renderer.toJSON())).not.toContain('fixture-secret');
  await act(async () => renderer.unmount());
});

test("loads versions only after opening a saved expert and selects its displayed version", async () => {
  const loadExperts = vi.fn(async (_cursor: string | null, _signal: AbortSignal) => directoryPage);
  const loadVersions = vi.fn(async (_expertId: string, _cursor: string | null, _signal: AbortSignal) => versionPage);
  const onSelect = vi.fn();
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...props({ loadExperts, loadVersions, onSelect })} />); });
  await act(async () => button(renderer, "composer-expert-selector").props.onPress());
  expect(loadExperts).toHaveBeenCalledTimes(1);
  expect(loadVersions).not.toHaveBeenCalled();
  await act(async () => button(renderer, "composer-expert-item-0").props.onPress());
  expect(loadVersions).toHaveBeenCalledTimes(1);
  expect(loadVersions.mock.calls[0][0]).toBe("expert-private-id");
  expect(button(renderer, "composer-expert-option-0").props.accessibilityLabel).toBe("Research guide · 2.4");
  expect(JSON.stringify(renderer.toJSON())).not.toContain("expert-private-id");
  await act(async () => button(renderer, "composer-expert-option-0").props.onPress());
  expect(onSelect).toHaveBeenCalledWith(choice);
  await act(async () => renderer.unmount());
});

test("keeps a selected draft expert visible and read-only when its directory capability is missing", async () => {
  const loadExperts = vi.fn(async (_cursor: string | null, _signal: AbortSignal) => directoryPage);
  const onSelect = vi.fn();
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...props({
    selection: choice, nextTurn: false, directorySupported: false, loadExperts, onSelect,
  })} />); });
  await act(async () => button(renderer, "composer-expert-selector").props.onPress());
  expect(loadExperts).not.toHaveBeenCalled();
  expect(renderer.root.findByProps({ testID: "composer-expert-status" }).props.children).toBe("The expert catalog is unavailable on this target. Update its KCoder app-server and reconnect.");
  expect(button(renderer, "composer-expert-none").props.disabled).toBe(false);
  await act(async () => button(renderer, "composer-expert-none").props.onPress());
  expect(onSelect).toHaveBeenCalledWith(null);
  await act(async () => renderer.unmount());
});

test("maps an old target's unknown expert scope method to upgrade guidance", async () => {
  const loadExperts = vi.fn(async (_cursor: string | null, _signal: AbortSignal) => {
    throw new MobileRpcError("Method not found", -32601, "remote");
  });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...props({ loadExperts })} />); });
  await act(async () => button(renderer, "composer-expert-selector").props.onPress());
  const error = renderer.root.findByProps({ testID: "composer-expert-load-error" });
  expect(error.props.children).toBe("The expert catalog is unavailable on this target. Update its KCoder app-server and reconnect.");
  await act(async () => renderer.unmount());
});

test("keeps a live task's bound expert label and clear action without directory management capability", async () => {
  const binding = {
    threadId: "thread-live",
    revision: 4,
    turns: [],
    expert: { definition: choice.reference, title: "Research guide", source: "expert" },
  };
  const snapshot = { threadId: "thread-live", cwd: "/workspace", connected: true, configurationReady: true };
  const task = {
    client: { supportsExperimental: vi.fn(() => false) }, clientGeneration: 1, runtimeInstanceNonce: 1,
    reconnectContext: {}, snapshot, supportsExperts: () => true, isDisposed: () => false,
    readExpert: vi.fn(async () => binding), selectExpert: vi.fn(async () => ({ ...binding, revision: 5, expert: null })),
    listExperts: vi.fn(async () => directoryPage),
    listExpertVersions: vi.fn(async () => versionPage),
  };
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<LiveTaskExpertSelector owner={{}} busyOwner={{}}
    task={task as never} snapshot={snapshot as never} scopeActive />); });
  const trigger = renderer.root.findByProps({ testID: "composer-expert-selector" });
  expect(trigger.props.accessibilityLabel).toContain("Research guide · 2.4");
  expect(trigger.props.disabled).toBe(false);
  expect(task.readExpert).toHaveBeenCalledTimes(1);
  expect(task.listExperts).not.toHaveBeenCalled();
  await act(async () => trigger.props.onPress());
  expect(renderer.root.findByProps({ testID: "composer-expert-status" }).props.children)
    .toBe("The expert catalog is unavailable on this target. Update its KCoder app-server and reconnect.");
  expect(button(renderer, "composer-expert-none").props.disabled).toBe(false);
  await act(async () => button(renderer, "composer-expert-none").props.onPress());
  expect(task.selectExpert).toHaveBeenCalledWith(null, 4);
  await act(async () => renderer.unmount());
});

test("keeps No expert available and shows a catalog failure without asking to enable Office", async () => {
  const loadExperts = vi.fn(async (_cursor: string | null, _signal: AbortSignal) => { throw new Error("AGENT_EXPERTS_UNSUPPORTED"); });
  const onSelect = vi.fn();
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...props({
    selection: choice, loadExperts, onSelect,
  })} />); });
  await act(async () => button(renderer, "composer-expert-selector").props.onPress());
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Enable Expert Management in Desktop settings");
  expect(button(renderer, "composer-expert-none").props.disabled).toBe(false);
  await act(async () => button(renderer, "composer-expert-none").props.onPress());
  expect(onSelect).toHaveBeenCalledWith(null);
  await act(async () => renderer.unmount());
});

test("allows a draft to clear its selected expert in unsupported orchestration mode without catalog reads", async () => {
  const loadExperts = vi.fn(async (_cursor: string | null, _signal: AbortSignal) => directoryPage);
  const onSelect = vi.fn();
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...props({
    selection: choice,
    nextTurn: false,
    availability: "unsupported",
    availabilityMessage: "Expert selection isn't available in orchestration sessions.",
    loadExperts,
    onSelect,
  })} />); });
  await act(async () => button(renderer, "composer-expert-selector").props.onPress());
  expect(loadExperts).not.toHaveBeenCalled();
  expect(button(renderer, "composer-expert-none").props.disabled).toBe(false);
  await act(async () => button(renderer, "composer-expert-none").props.onPress());
  expect(onSelect).toHaveBeenCalledWith(null);
  await act(async () => renderer.unmount());
});

test("an external menu request opens the selector from a recoverable current-read error without rendering its Composer trigger", async () => {
  const onRetryCurrent = vi.fn();
  const openRequest = {};
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<TaskExpertSelector {...props({
    selection: undefined,
    availability: "error",
    availabilityMessage: "The current expert could not be read.",
    onRetryCurrent,
    openRequest,
    hideTrigger: true,
  })} />); });
  expect(renderer.root.findAllByProps({ testID: "composer-expert-selector" })).toHaveLength(0);
  expect(button(renderer, "composer-expert-retry-current")).toBeDefined();
  await act(async () => button(renderer, "composer-expert-retry-current").props.onPress());
  expect(onRetryCurrent).toHaveBeenCalledTimes(1);
  await act(async () => button(renderer, "composer-expert-close").props.onPress());
  await act(async () => renderer.update(<TaskExpertSelector {...props({
    selection: undefined,
    availability: "error",
    availabilityMessage: "The current expert could not be read.",
    onRetryCurrent,
    openRequest,
    hideTrigger: true,
  })} />));
  expect(renderer.root.findAllByProps({ testID: "composer-expert-close" })).toHaveLength(0);
  await act(async () => renderer.unmount());
});

test("an external request shows the initial binding read and loads the directory when it becomes ready", async () => {
  const binding = { threadId: "thread-live", revision: 1, turns: [], expert: null };
  let resolveRead!: (value: typeof binding) => void;
  const snapshot = { threadId: "thread-live", cwd: "/workspace", connected: true, configurationReady: true };
  const task = {
    client: { supportsExperimental: () => true }, clientGeneration: 1, runtimeInstanceNonce: 1, reconnectContext: {}, snapshot,
    supportsExperts: () => true, isDisposed: () => false,
    readExpert: vi.fn(() => new Promise<typeof binding>(resolve => { resolveRead = resolve; })),
    selectExpert: vi.fn(),
    listExperts: vi.fn(async (_language: string, _cursor?: string, _signal?: AbortSignal) => directoryPage),
    listExpertVersions: vi.fn(async (_expertId: string, _cursor?: string, _signal?: AbortSignal) => versionPage),
  };
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<LiveTaskExpertSelector owner={{}} busyOwner={{}}
    task={task as never} snapshot={snapshot as never} scopeActive hideTrigger openRequest={{}} />); });
  expect(renderer.root.findAllByProps({ testID: "composer-expert-selector" })).toHaveLength(0);
  expect(renderer.root.findAllByProps({ testID: "task-expert-selector-sheet" })).toHaveLength(1);
  expect(JSON.stringify(renderer.toJSON())).toContain("Checking the current expert selection");
  expect(task.listExperts).not.toHaveBeenCalled();
  await act(async () => { resolveRead(binding); await Promise.resolve(); });
  expect(task.listExperts).toHaveBeenCalledTimes(1);
  expect(button(renderer, "composer-expert-item-0")).toBeDefined();
  await act(async () => renderer.unmount());
});

test("keeps send locked after an unknown CAS until one authoritative read succeeds", async () => {
  const binding = {
    threadId: "thread-live",
    revision: 8,
    turns: [],
    expert: { definition: { ...choice.reference, version: "2.3", definitionSha256: "b".repeat(64) }, title: "Research guide", source: "expert" },
  };
  let readCount = 0;
  const snapshot = { threadId: "thread-live", cwd: "/workspace", connected: true, configurationReady: true };
  const task = {
    client: { supportsExperimental: () => true },
    clientGeneration: 1,
    runtimeInstanceNonce: 1,
    reconnectContext: {},
    snapshot,
    supportsExperts: () => true,
    isDisposed: () => false,
    readExpert: vi.fn(async (_signal?: AbortSignal) => {
      readCount += 1;
      if (readCount === 2) throw new Error("lost read receipt");
      return binding;
    }),
    selectExpert: vi.fn(async () => { throw new Error("CAS receipt lost"); }),
    listExperts: vi.fn(async (_language: string, _cursor?: string, _signal?: AbortSignal) => directoryPage),
    listExpertVersions: vi.fn(async (_expertId: string, _cursor?: string, _signal?: AbortSignal) => versionPage),
  };
  const onBusyChange = vi.fn();
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<LiveTaskExpertSelector owner={{}} busyOwner={{}} task={task as never}
    snapshot={snapshot as never} scopeActive onBusyChange={onBusyChange} />); });
  expect(renderer.root.findByProps({ testID: "composer-expert-selector" }).props.accessibilityLabel).toContain("Research guide · 2.3");
  await act(async () => button(renderer, "composer-expert-selector").props.onPress());
  await act(async () => button(renderer, "composer-expert-item-0").props.onPress());
  await act(async () => button(renderer, "composer-expert-option-0").props.onPress());
  expect(task.selectExpert).toHaveBeenCalledTimes(1);
  expect(onBusyChange.mock.calls[onBusyChange.mock.calls.length - 1]?.[0]).toBe(true);
  await act(async () => button(renderer, "composer-expert-retry-current").props.onPress());
  expect(task.readExpert).toHaveBeenCalledTimes(3);
  expect(task.selectExpert).toHaveBeenCalledTimes(1);
  expect(onBusyChange.mock.calls[onBusyChange.mock.calls.length - 1]?.[0]).toBe(false);
  expect(renderer.root.findByProps({ testID: "composer-expert-selector" }).props.accessibilityLabel).toContain("Research guide · 2.3");
  task.clientGeneration = 2;
  await act(async () => button(renderer, "composer-expert-option-0").props.onPress());
  expect(task.selectExpert).toHaveBeenCalledTimes(1);
  await act(async () => renderer.unmount());
});

test("a same-thread reconnect keeps the lost-CAS lock until the new generation can read the binding", async () => {
  const binding = {
    threadId: "thread-live",
    revision: 8,
    turns: [],
    expert: { definition: { ...choice.reference, version: "2.3", definitionSha256: "b".repeat(64) }, title: "Research guide", source: "expert" },
  };
  let readCount = 0;
  let rejectMutation!: (reason: Error) => void;
  const snapshot = { threadId: "thread-live", cwd: "/workspace", connected: true, configurationReady: true };
  const task = {
    client: { supportsExperimental: () => true },
    clientGeneration: 1,
    runtimeInstanceNonce: 1,
    reconnectContext: {},
    snapshot,
    supportsExperts: () => true,
    isDisposed: () => false,
    readExpert: vi.fn(async (_signal?: AbortSignal) => {
      readCount += 1;
      if (readCount === 2) throw new Error("new generation read failed");
      return binding;
    }),
    selectExpert: vi.fn(() => new Promise((_resolve, reject) => { rejectMutation = reject; })),
    listExperts: vi.fn(async (_language: string, _cursor?: string, _signal?: AbortSignal) => directoryPage),
    listExpertVersions: vi.fn(async (_expertId: string, _cursor?: string, _signal?: AbortSignal) => versionPage),
  };
  const firstOwner = {};
  const nextOwner = {};
  const busyOwner = {};
  const onBusyChange = vi.fn();
  let renderer!: ReactTestRenderer;
  const panel = (owner: object, openRequest?: object, hideTrigger = false) => <LiveTaskExpertSelector owner={owner} busyOwner={busyOwner}
    task={task as never} snapshot={snapshot as never} scopeActive openRequest={openRequest} hideTrigger={hideTrigger} onBusyChange={onBusyChange} />;
  await act(async () => { renderer = create(panel(firstOwner)); });
  await act(async () => button(renderer, "composer-expert-selector").props.onPress());
  await act(async () => button(renderer, "composer-expert-item-0").props.onPress());
  await act(async () => button(renderer, "composer-expert-option-0").props.onPress());
  expect(task.selectExpert).toHaveBeenCalledTimes(1);
  expect(onBusyChange.mock.calls[onBusyChange.mock.calls.length - 1]?.[0]).toBe(true);

  task.clientGeneration = 2;
  await act(async () => { renderer.update(panel(nextOwner, undefined, true)); await Promise.resolve(); });
  expect(task.readExpert).toHaveBeenCalledTimes(2);
  await act(async () => { rejectMutation(new Error("lost CAS receipt")); await Promise.resolve(); });
  expect(task.selectExpert).toHaveBeenCalledTimes(1);
  expect(task.readExpert).toHaveBeenCalledTimes(2);
  expect(onBusyChange.mock.calls[onBusyChange.mock.calls.length - 1]?.[0]).toBe(true);

  const recoveryRequest = {};
  await act(async () => renderer.update(panel(nextOwner, recoveryRequest, true)));
  expect(button(renderer, "composer-expert-retry-current")).toBeDefined();
  await act(async () => button(renderer, "composer-expert-retry-current").props.onPress());
  expect(task.readExpert).toHaveBeenCalledTimes(3);
  expect(task.selectExpert).toHaveBeenCalledTimes(1);
  expect(onBusyChange.mock.calls[onBusyChange.mock.calls.length - 1]?.[0]).toBe(false);
  expect(renderer.root.findAllByProps({ testID: "composer-expert-selector" })).toHaveLength(0);
  expect(button(renderer, "composer-expert-item-0").props.accessibilityState.selected).toBe(true);
  await act(async () => renderer.unmount());
});
