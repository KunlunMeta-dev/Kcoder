import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { TaskComposerNotices } from "./TaskComposerNotices";
import { setLocale } from "@/i18n";
vi.mock("react-native", async original => ({ ...await original<typeof import("react-native")>(), TextInput: "TextInput",
  Modal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => visible ? <>{children}</> : null }));
vi.mock("@/storage/interface-version", () => ({ useInterfaceVersion: () => "v3" }));
vi.mock("@/components/keyboard-safe-view", () => ({ KeyboardSafeView: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("lucide-react-native", () => ({ PencilLine: () => null, Trash2: () => null, X: () => null }));
const queued = { id: "stable-id", content: "Hello", attachments: [], createdAt: 1 };
const owner = {};
let renderer: ReactTestRenderer | undefined;
const button = (id: string) => renderer!.root.findAll(node => node.props.testID === id && typeof node.props.onPress === "function")[0];
const input = () => renderer!.root.findByType("TextInput" as React.ElementType);
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); setLocale("zh-CN"); });
afterEach(async () => { if (renderer) await act(async () => renderer!.unmount()); renderer = undefined; vi.unstubAllGlobals(); });
const props = () => ({ owner, messages: [queued], notice: null, editable: true, onEdit: vi.fn(async () => {}), onRemove: vi.fn(), onDismissNotice: vi.fn() });
it("renders compact rows directly, with edit/delete and without the numbered disclosure or metadata", async () => {
  const value = props(); await act(async () => { renderer = create(<TaskComposerNotices {...value} />); });
  const text = JSON.stringify(renderer!.toJSON());
  expect(text).toContain("Hello"); expect(text).not.toContain("等待当前回合");
  expect(text).not.toContain("composer-notices-toggle"); expect(text).not.toContain("queueIndex");
  expect(button("edit-queued-message-0")).toBeDefined();
  await act(async () => button("remove-queued-message-0").props.onPress());
  expect(value.onRemove).toHaveBeenCalledExactlyOnceWith("stable-id");
});
it("saves through the original queue ID while retaining the expected original text", async () => {
  const value = props(); await act(async () => { renderer = create(<TaskComposerNotices {...value} />); });
  await act(async () => button("edit-queued-message-0").props.onPress());
  await act(async () => input().props.onChangeText("Edited"));
  await act(async () => button("queued-message-edit-save").props.onPress());
  expect(value.onEdit).toHaveBeenCalledExactlyOnceWith("stable-id", "Hello", "Edited");
  expect(renderer!.root.findAllByType("TextInput" as React.ElementType)).toHaveLength(0);
});
it("retains editor text on save failure and disables edits when delivery starts", async () => {
  const value = props(); value.onEdit.mockRejectedValue(new Error("owned persistence failed"));
  await act(async () => { renderer = create(<TaskComposerNotices {...value} />); });
  await act(async () => button("edit-queued-message-0").props.onPress());
  await act(async () => input().props.onChangeText("Keep my edit"));
  await act(async () => button("queued-message-edit-save").props.onPress());
  expect(input().props.value).toBe("Keep my edit");
  expect(renderer!.root.findAll(node => node.props.testID === "queued-message-edit-error").length).toBeGreaterThan(0);
  await act(async () => renderer!.update(<TaskComposerNotices {...value} editable={false} />));
  expect(button("queued-message-edit-save").props.disabled).toBe(true);
});
it("a late save from the previous owner cannot close a new owner's editor", async () => {
  let finish!: () => void;
  const value = props(); value.onEdit.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  await act(async () => { renderer = create(<TaskComposerNotices {...value} />); });
  await act(async () => button("edit-queued-message-0").props.onPress());
  await act(async () => button("queued-message-edit-save").props.onPress());
  await act(async () => renderer!.update(<TaskComposerNotices {...value} owner={{}} />));
  await act(async () => button("edit-queued-message-0").props.onPress());
  await act(async () => input().props.onChangeText("New owner's edit"));
  await act(async () => finish());
  expect(input().props.value).toBe("New owner's edit");
});
