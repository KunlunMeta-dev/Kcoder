/** Preserve 128-bit lowercase hex locators on Web and Expo native hosts. */
export async function createAttachmentIdentity(): Promise<string> {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    // Lazy loading keeps ordinary Web/Node consumers out of native modules.
    // This SDK method has no Math.random fallback, including development mode.
    const { getRandomValues } = await import("expo-crypto");
    getRandomValues(bytes);
  }
  return [...bytes].map(value => value.toString(16).padStart(2, "0")).join("");
}
