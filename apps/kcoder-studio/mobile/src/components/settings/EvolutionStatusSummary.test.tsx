import React from "react";
import { createRequire } from "node:module";
import { beforeEach, expect, test, vi } from "vitest";
import { initLocale } from "@/i18n";
import { themeTestHelpers } from "@/theme";
import {
  evolutionStatusTotals,
  readTargetEvolutionStatus,
  supportsTargetEvolution,
  type TargetEvolutionStatus,
} from "@/storage/target-evolution";
import { EvolutionStatusView } from "./EvolutionStatusSummary";

const { renderToStaticMarkup } = createRequire(import.meta.url)(
  "react-dom/server",
) as { renderToStaticMarkup(element: React.ReactNode): string };

vi.mock("@/components/settings/SettingsTargetContext", () => ({ useSettingsTarget: vi.fn() }));
vi.mock("@/components/settings/settings-layout", async () => {
  const ReactRuntime = await import("react");
  const { Text, View } = await import("react-native");
  return {
    SettingsGroup: ({ testID, title, children }: { testID?: string; title?: string; children?: React.ReactNode }) =>
      ReactRuntime.createElement(View, { testID }, title ? ReactRuntime.createElement(Text, null, title) : null, children),
  };
});

const status: TargetEvolutionStatus = {
  enabled: true,
  mode: "propose",
  disabledReason: null,
  targets: [
    { type: "skill", enabled: true, implemented: true, learnedItems: 4, pendingProposals: 2 },
    { type: "preference", enabled: true, implemented: true, learnedItems: 1, pendingProposals: 0 },
    { type: "tool_usage", enabled: true, implemented: false, learnedItems: 0, pendingProposals: 0 },
  ],
};

beforeEach(() => {
  themeTestHelpers.reset();
  initLocale("en");
});

test("the status is offered only when the target negotiated selfEvolutionV1", () => {
  expect(supportsTargetEvolution({ gateway: {}, appServer: null })).toBe(false);
  expect(supportsTargetEvolution({ gateway: {}, appServer: { experimental: {} } })).toBe(false);
  expect(
    supportsTargetEvolution({ gateway: {}, appServer: { experimental: { selfEvolutionV1: true } } }),
  ).toBe(true);
});

test("reads evolution/status and validates its shape", async () => {
  const request = vi.fn().mockResolvedValue({
    ...status,
    model: { selection: "follow_session", available: true },
    usageThisMonth: { inputTokens: 0, outputTokens: 0 },
    jobs: [],
  });
  const result = await readTargetEvolutionStatus(request as never);
  expect(request).toHaveBeenCalledWith("evolution/status", {});
  expect(evolutionStatusTotals(result)).toEqual({ learnedItems: 5, pendingProposals: 2 });
  await expect(
    readTargetEvolutionStatus(vi.fn().mockResolvedValue({ enabled: "yes" }) as never),
  ).rejects.toThrow("invalid self-evolution status");
});

test("renders enabled state, mode and counts as read-only text", () => {
  const html = renderToStaticMarkup(<EvolutionStatusView status={status} failed={false} />);
  expect(html).toContain("Self-evolution");
  expect(html).toContain("On · Learn and propose changes");
  expect(html).toContain("Learning types on: 2 · learned items: 5 · pending proposals: 2");
  expect(html).toContain("Change self-evolution settings in KCoder Studio on desktop.");
  expect(html).not.toContain('role="switch"');
  const skipped = renderToStaticMarkup(
    <EvolutionStatusView
      status={{ ...status, diagnostics: { duplicateRecords: 0, futureRecords: 0, invalidRecords: 0, tornTail: false, projectScopeIssue: "data_root_inside_project" } }}
      failed={false}
    />,
  );
  expect(skipped).toContain("Project-scope learning is skipped");
  initLocale("zh-CN");
  expect(renderToStaticMarkup(<EvolutionStatusView status={null} failed />)).toContain(
    "无法加载此目标的自进化状态。",
  );
});
