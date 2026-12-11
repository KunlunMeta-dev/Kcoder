import { useSyncExternalStore } from "react";
import { getAppPreferencesSnapshot, subscribeAppPreferences, type InterfaceVersion } from "./app-preferences";

/** Device-local UI choice. Switching it preserves owners; all variants share the draft landing route. */
const getVersion = (): InterfaceVersion => getAppPreferencesSnapshot().interfaceVersion;

export function useInterfaceVersion(): InterfaceVersion {
  return useSyncExternalStore(subscribeAppPreferences, getVersion, getVersion);
}
