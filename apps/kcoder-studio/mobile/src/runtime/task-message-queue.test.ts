import { describe, expect, it, vi } from "vitest";
import { TaskMessageQueue, taskMessageQueue } from "./task-message-queue";

const message = (id: string) => ({ id, content: id, attachments: [], createdAt: 1 });

describe("TaskMessageQueue", () => {
  it("按入队顺序取出，并允许失败后放回队首", () => {
    const queue = new TaskMessageQueue();
    const listener = vi.fn();
    queue.subscribe(listener);
    queue.enqueue(message("a"));
    queue.enqueue(message("b"));
    expect(queue.takeFirst()?.id).toBe("a");
    queue.prepend(message("a"));
    expect(queue.getSnapshot().map((item) => item.id)).toEqual(["a", "b"]);
    expect(listener).toHaveBeenCalledTimes(4);
  });

  it("同一任务 owner 在面板重挂载后复用队列", () => {
    const owner = {};
    expect(taskMessageQueue(owner)).toBe(taskMessageQueue(owner));
    expect(taskMessageQueue(owner)).not.toBe(taskMessageQueue({}));
  });

  it("能从持久化状态恢复队列副本", () => {
    const queue = new TaskMessageQueue();
    const restored = [message("persisted")];
    queue.replace(restored);
    restored[0].content = "mutated";
    expect(queue.first()?.content).toBe("persisted");
  });

  it("首次派发前持久化并冻结权限，失败重试不会因选择变化而改写稳定ID", async () => {
    const queue = new TaskMessageQueue();
    queue.enqueue(message("queued-stable") as ReturnType<typeof message> & { attachments: [] });
    const persisted: unknown[] = [];
    const first = await queue.freezePermissionMode("queued-stable", "ask", async (items) => {
      persisted.push(items);
    });
    const retry = await queue.freezePermissionMode("queued-stable", "yolo", async (items) => {
      persisted.push(items);
    });

    expect(first).toBe("ask");
    expect(retry).toBe("ask");
    expect(queue.first()).toMatchObject({ id: "queued-stable", permissionMode: "ask" });
    expect(persisted).toHaveLength(2);
    expect(persisted[0]).toMatchObject([{ id: "queued-stable", permissionMode: "ask" }]);
  });

  it("持久化失败时保留已捕获权限，并阻止本次 dispatch", async () => {
    const queue = new TaskMessageQueue();
    queue.enqueue(message("queued-stable") as ReturnType<typeof message> & { attachments: [] });

    await expect(
      queue.freezePermissionMode("queued-stable", "bypass", async () => {
        throw new Error("storage unavailable");
      }),
    ).rejects.toThrow("storage unavailable");
    expect(queue.first()).toMatchObject({ id: "queued-stable", permissionMode: "bypass" });
  });

  it("达到持久化上限后明确拒绝而不是让重启静默丢消息", () => {
    const queue = new TaskMessageQueue();
    for (let index = 0; index < 20; index += 1) queue.enqueue(message(String(index)));
    expect(() => queue.enqueue(message("overflow"))).toThrow("最多排队 20 条");
  });
});

it("edits the original queued identity and attachments before dispatch, without changing its permission", async () => {
  const queue = new TaskMessageQueue();
  const attachments = [{ path: "/owned/file.pdf", filename: "file.pdf", mimeType: "application/pdf", fileSize: 2 }];
  queue.enqueue({ ...message("stable"), attachments, permissionMode: "ask" });
  let finish!: () => void;
  const persist = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const pending = queue.editContent("stable", "stable", "Edited text", persist);
  expect(queue.first()).toBeUndefined();
  expect(queue.remove("stable")).toBeUndefined();
  await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce());
  expect(persist).toHaveBeenCalledWith([{ id: "stable", content: "Edited text", attachments, permissionMode: "ask", createdAt: 1 }]);
  finish(); await pending;
  expect(queue.first()).toMatchObject({ id: "stable", content: "Edited text", attachments, permissionMode: "ask" });
});

it("a failed edit save retains the chosen text and the normal dispatch gate must persist it again", async () => {
  const queue = new TaskMessageQueue(); queue.enqueue(message("stable"));
  await expect(queue.editContent("stable", "stable", "Chosen text", async () => { throw new Error("disk unavailable"); })).rejects.toThrow("disk unavailable");
  expect(queue.first()?.content).toBe("Chosen text");
  const persist = vi.fn(async () => {});
  await queue.freezePermissionMode("stable", "ask", persist);
  expect(persist).toHaveBeenCalledWith([expect.objectContaining({ id: "stable", content: "Chosen text" })]);
});

it("rejects stale, staging, empty and removed queue edits without persistence", async () => {
  const queue = new TaskMessageQueue(); queue.enqueue(message("stable"));
  queue.enqueue({ ...message("staging"), staging: true });
  const persist = vi.fn(async () => {});
  for (const [id, original, content] of [["stable", "older text", "new"], ["stable", "stable", " "], ["staging", "staging", "new"], ["removed", "removed", "new"]])
    await expect(queue.editContent(id, original, content, persist)).rejects.toThrow();
  expect(persist).not.toHaveBeenCalled(); expect(queue.first()?.content).toBe("stable");
});
