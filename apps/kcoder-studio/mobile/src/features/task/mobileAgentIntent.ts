import { t } from "@/i18n";
import AsyncStorage from "@react-native-async-storage/async-storage";

/** UI lookup handles only; accepted commands remain authoritative on the target. */
export interface MobileAgentIntent {
  clientMessageId: string;
  createdAt: number;
}
const prefix = "kcoder.mobile.agent-intent.v1:";
export function agentIntentKey(scope: string): string {
  return prefix + encodeURIComponent(scope);
}
async function loadAgentIntent(
  scope: string,
): Promise<MobileAgentIntent | null> {
  const raw = await AsyncStorage.getItem(agentIntentKey(scope));
  if (!raw) return null;
  if (raw.length > 1024)
    throw new Error(t("task.the_agent_query_record_is_too_large"));
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object")
    throw new Error(t("task.the_agent_query_record_is_invalid"));
  const row = value as Partial<MobileAgentIntent>;
  if (
    typeof row.clientMessageId !== "string" ||
    !/^cmd:\d+:[a-zA-Z0-9-]{1,128}$/.test(row.clientMessageId) ||
    !Number.isSafeInteger(row.createdAt)
  )
    throw new Error(t("task.the_agent_query_record_is_invalid"));
  return { clientMessageId: row.clientMessageId, createdAt: row.createdAt! };
}
let mutation = Promise.resolve();
export function readAgentIntent(scope: string): Promise<MobileAgentIntent | null> {
  return serialize(() => loadAgentIntent(scope));
}
function serialize<T>(write: () => Promise<T>): Promise<T> {
  const current = mutation.then(write);
  mutation = current.then(() => {}, () => {});
  return current;
}
export function saveAgentIntent(
  scope: string,
  intent: MobileAgentIntent,
  canDispatch?: () => boolean,
): Promise<boolean> {
  return serialize(async () => {
    if (canDispatch && !canDispatch()) return false;
    const key = agentIntentKey(scope);
    if (key.length > 2048)
      throw new Error(t("task.the_agent_query_scope_is_too_large"));
    const existing = await loadAgentIntent(scope);
    if (existing) {
      if (existing.clientMessageId === intent.clientMessageId)
        return !canDispatch || canDispatch();
      throw new Error(t("task.the_original_instruction_result_is_unknown_its_query"));
    }
    const keys = (await AsyncStorage.getAllKeys()).filter((value) =>
      value.startsWith(prefix),
    );
    if (!keys.includes(key) && keys.length >= 128)
      throw new Error(
        t("task.agent_query_records_are_full_check_the_original"),
      );
    const rows = await AsyncStorage.multiGet(keys);
    const value = JSON.stringify({
      clientMessageId: intent.clientMessageId,
      createdAt: intent.createdAt,
    });
    const size =
      new TextEncoder().encode(key + value).byteLength +
      rows.reduce(
        (total, [other, body]) =>
          other === key
            ? total
            : total + new TextEncoder().encode(other + (body ?? "")).byteLength,
        0,
      );
    if (size > 64 * 1024)
      throw new Error(t("task.agent_query_records_exceed_the_capacity_limit"));
    await AsyncStorage.setItem(key, value);
    if (canDispatch && !canDispatch()) {
      // Storage readers queued behind this write must never observe an abandoned preflight.
      await AsyncStorage.removeItem(key);
      return false;
    }
    return true;
  });
}
export function clearAgentIntent(scope: string, clientMessageId: string): Promise<void> {
  return serialize(async () => {
    const existing = await loadAgentIntent(scope);
    if (existing?.clientMessageId === clientMessageId)
      await AsyncStorage.removeItem(agentIntentKey(scope));
  });
}
