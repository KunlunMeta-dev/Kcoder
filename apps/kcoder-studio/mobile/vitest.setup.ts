import { vi } from "vitest";

// Node tests have no Expo host. Version fixtures can override this per suite.
vi.mock("expo-constants", () => ({ default: {} }));

// Component copy assertions share one device locale; locale-specific tests supply their own navigator.
if (globalThis.navigator) {
  Object.defineProperties(globalThis.navigator, {
    language: { configurable: true, get: () => "en-US" },
    languages: { configurable: true, get: () => ["en-US", "en"] },
  });
}
