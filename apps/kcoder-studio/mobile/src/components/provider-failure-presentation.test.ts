import { expect, test } from "vitest";
import { providerFailureSummary } from "./provider-failure-presentation";

test("body size failures identify the request and include measured bytes without guessing a limit", () => {
  const failure = {
    category: "invalid_parameter" as const, recovery_action: "needs_human" as const, http_status: 413,
    retryable: false, resume_safe: false, request_body_bytes: 2_097_152,
  };
  expect(providerFailureSummary(failure)).toMatch(/2(?:\.0+)? MiB/);
  expect(providerFailureSummary(failure)).toMatch(/image|图片/i);
  expect(providerFailureSummary({ ...failure, http_status: 400 })).not.toMatch(/MiB/);
  expect(providerFailureSummary({ ...failure, category: "context_length_exceeded" })).not.toMatch(/MiB/);
});
