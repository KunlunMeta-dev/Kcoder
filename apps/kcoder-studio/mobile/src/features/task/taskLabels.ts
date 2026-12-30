import { t } from "@/i18n";
import type { ThreadGoal, ToolCallView } from "@/runtime/task-runtime";
import { formatGoalProgress } from "../../../../shared/goalProgress";
import { toolActivityName } from "../../../../shared/toolActivityName";

export function toolCallLabel(tool: ToolCallView): string {
  if (/^web_?search$/i.test(tool.name)) return t("web_sources.search");
  if (/^web_?fetch$/i.test(tool.name)) return t("web_sources.fetch");
  return toolActivityName(tool.name, tool.input);
}

export function taskOpenError(value: unknown): string {
  const message = value instanceof Error ? value.message : String(value);
  if (
    message === "thread is already active in another Gateway client" ||
    /^session is already active in another app-server: .+$/.test(message)
  ) {
    return t("task.this_task_is_running_in_another_client_stop");
  }
  if (/session.*(?:expired|invalid)|authentication/i.test(message))
    return t("task.the_gateway_session_has_expired_reconnect_in_settings");
  return message;
}

export function goalLabel(goal: ThreadGoal): string {
  return goal.mode === "strict"
    ? "Goal Pro"
    : goal.mode === "arrangement"
      ? "UltGoal"
      : "Goal";
}

const goalStatusLocaleSuffix: Record<ThreadGoal["status"], string> = {
  active: "active", paused: "paused", blocked: "blocked", complete: "complete", cancelled: "cancelled",
  usageLimited: "usage_limited", budgetLimited: "budget_limited",
};

export function goalStatusLabel(goal: ThreadGoal, compact = false): string {
  return `${goalLabel(goal)}${compact ? " " : " · "}${t(`task.goal_status_${goalStatusLocaleSuffix[goal.status]}`)}`;
}

export function goalProgressLabel(goal: ThreadGoal): string {
  return formatGoalProgress(goal, (key, params) => t(`task.${key}`, params));
}

export function goalStatusNotice(goal: ThreadGoal | null): string {
  if (!goal) return t("task.no_current_goal");
  const budget = goal.tokenBudget == null ? "" : ` / ${goal.tokenBudget}`;
  return [
    `${goalStatusLabel(goal)} · ${goal.tokensUsed}${budget} tokens · ${goal.timeUsedSeconds}s`,
    goalProgressLabel(goal),
    goal.objective,
  ].filter(Boolean).join("\n");
}

export function goalHistoryNotice(
  goals: ThreadGoal[],
  mode: ThreadGoal["mode"],
): string {
  if (goals.length === 0)
    return t("task.no_completed_blocked_or_budgetlimited_goals_in_history");
  const requestedLabel =
    mode === "strict"
      ? "Goal Pro"
      : mode === "arrangement"
        ? "UltGoal"
        : "Goal";
  return `${t("task.goal_history", { label: requestedLabel })}\n${goals
    .slice(-20)
    .reverse()
    .map((goal) => `${goal.status} · ${goal.mode} · ${goal.objective}`)
    .join("\n")}`;
}

export function goalIsUnfinished(goal: ThreadGoal): boolean {
  return (
    goal.status === "active" ||
    goal.status === "paused" ||
    goal.status === "blocked"
  );
}
