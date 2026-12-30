import { beforeEach, describe, expect, it } from "vitest";
import { initLocale } from "@/i18n";
beforeEach(() => initLocale("zh-CN"));
import { runtimeErrorSummary } from "./runtime-error";

describe("runtimeErrorSummary", () => {
  it("localizes both new and older continuation capability rejections", () => {
    for (const error of ["FAILED_TURN_PRESENTATION_MISMATCH", "Failed-turn continuation requires the original Studio mode and presentation tools. Start a new turn explicitly to change mode or client capabilities"]) {
      expect(runtimeErrorSummary(error)).toContain("当前服务器尚不支持");
      expect(runtimeErrorSummary(error)).toContain("升级服务器");
    }
    initLocale("en");
    expect(runtimeErrorSummary("FAILED_TURN_PRESENTATION_MISMATCH")).toContain("Upgrade the server");
  });
  it("保留未识别的运行时错误原文", () => {
    expect(runtimeErrorSummary("运行目标无法读取当前配置目录")).toBe("运行目标无法读取当前配置目录");
  });
  it("显示工具重复调用的停止原因", () => {
    expect(runtimeErrorSummary("doom loop detected: tool `WebFetch` was called 6 times in a row with identical input; the turn was stopped to avoid burning the budget"))
      .toBe("工具重复调用，本回合已停止。");
  });
  it("将额度错误转换为适合手机阅读的提示", () => {
    expect(
      runtimeErrorSummary(
        "API error 403: no enabled billing rate for MiniMax-M3",
      ),
    ).toBe("当前模型没有可用额度或计费配置，请切换模型或检查 Provider 账户。");
  });

  it("将鉴权错误转换为不暴露原始响应的提示", () => {
    expect(
      runtimeErrorSummary(
        "authentication_error: Incorrect API key provided secret-value",
      ),
    ).toBe("Provider 拒绝了请求，请检查 API key、模型权限和账户状态。");
    expect(runtimeErrorSummary("401 billing configuration rejected")).toBe(
      "Provider 拒绝了请求，请检查 API key、模型权限和账户状态。",
    );
  });

  it("保留简短错误并折叠未知的超长错误", () => {
    expect(runtimeErrorSummary("连接已断开")).toBe("连接已断开");
    expect(runtimeErrorSummary("x".repeat(300))).toBe(
      "请求失败，服务端返回了较长的技术信息。",
    );
  });
});


it("跨会话本地拒绝不提示换模型，真实 HTTP 503 继续使用服务错误提示", () => {
  expect(runtimeErrorSummary("KCoder peer turn authorization failed [peer_provider_start_original_read_busy]")).toBe("跨会话执行未能继续");
  expect(runtimeErrorSummary("Provider error: unknown_error; HTTP 503. Response details withheld.")).toBe("模型服务暂不可用，请稍后重试。");
});
