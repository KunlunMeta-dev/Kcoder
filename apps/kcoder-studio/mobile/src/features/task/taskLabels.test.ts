import { MobileRpcError } from "@/gateway/rpc";
import { initLocale, t } from "@/i18n";
import { describe, expect, it } from "vitest";
import { goalStatusNotice, taskOpenError } from "./taskLabels";

const otherClient = () => t("task.this_task_is_running_in_another_client_stop");

it("shows localized Goal progress and the effective limit separately from the objective", () => {
  initLocale("zh-CN");
  const notice = goalStatusNotice({
    threadId: "thread", goalId: "goal", revision: 2, mode: "strict", status: "paused",
    verificationKind: "answer", timeUsedSeconds: 5, tokensUsed: 10, tokenBudget: null,
    turnCount: 3, createdAt: 1, updatedAt: 2, objective: "保留原文",
    lastContinuationReason: "continue", lastProgressKind: "noProgress", stallCount: 1,
    continuationCount: 2, autoContinuationLimit: 0,
  });
  expect(notice.split("\n")).toEqual([
    "Goal Pro · 已暂停 · 10 tokens · 5s",
    "为完成剩余工作续跑 · 1 轮自动续跑无进展 · 累计续跑 2 次 · 自动续跑已关闭",
    "保留原文",
  ]);
});

describe("taskOpenError", () => {
  it.each([
    "thread is already active in another Gateway client",
    "session is already active in another app-server: /var/lib/kcoder/session.lock",
  ])("maps the confirmed cross-client ownership error: %s", message => {
    expect(taskOpenError(new MobileRpcError(message, -32023, "remote"))).toBe(otherClient());
  });

  it.each([
    "permission denied while checking the session lease at /workspace/.kcoder/session.lock",
    "failed to open session lease /workspace/.kcoder/session.lock: permission denied",
    "release of the session lease failed: lock owner changed",
    "temporary thread belongs to another Gateway client",
    "resource belongs to another Gateway client",
    "Acceptance recovery owner changed",
    "Project pin reconciliation failed after owner changed",
    "ordinary task resume failure",
  ])("preserves unrelated error semantics: %s", message => {
    expect(taskOpenError(new MobileRpcError(message, -32023, "remote"))).toBe(message);
  });

  it("keeps the existing Gateway authentication recovery message", () => {
    expect(taskOpenError(new MobileRpcError("Gateway authentication failed", 401, "remote")))
      .toBe(t("task.the_gateway_session_has_expired_reconnect_in_settings"));
  });
});
