import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { withLocalMetadata } from "./context-lock";
import { metadataStorage } from "./metadata-authority";
import { isProfileStateRemovalPending } from "./profile-state-removal";

export const reviewPrefix = (profileId: string) =>
  "kcoder-studio:team-review:v1:" + encodeURIComponent(profileId) + ":";
const validId = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

// A local entry is only an opaque selector for the native receipt. No token,
// project content, decision or authority survives in metadata.
export function reviewReceipt(profileId: string, scope: string, current: () => boolean) {
  const key = reviewPrefix(profileId) + bytesToHex(sha256(scope));
  const verify = () => {
    if (!current() || isProfileStateRemovalPending(profileId)) throw Error("TEAM_OWNER_CHANGED");
  };
  async function update(action: "read" | "begin" | "clear", request?: string) {
    return withLocalMetadata("gateway-profile-index", async (authority) => {
      const storage = metadataStorage(authority, verify);
      const old = await storage.getItem(key);
      verify();
      if (old !== null && !validId(old)) throw Error("TEAM_INVALID_RECEIPT");
      if (action === "read") return old;
      if (!request || !validId(request)) throw Error("TEAM_INVALID_RECEIPT");
      if (action === "begin") {
        if (old !== null) throw Error("TEAM_REVIEW_PENDING");
        await storage.setItem(key, request);
      } else if (request === old) await storage.removeItem(key);
      return old;
    });
  }
  return {
    read: () => update("read"),
    begin: (request: string) => update("begin", request),
    clear: (request: string) => update("clear", request),
  };
}
