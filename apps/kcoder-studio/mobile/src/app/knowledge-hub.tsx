import { SettingsTargetProvider } from "@/components/settings/SettingsTargetContext";
import { KnowledgeHubScreen } from "@/features/knowledge-hub/KnowledgeHubScreen";

/** Server knowledge bases (Knowledge Hub) of the selected runtime target, read-only on Mobile. */
export default function KnowledgeHubRoute() {
  return (
    <SettingsTargetProvider>
      <KnowledgeHubScreen />
    </SettingsTargetProvider>
  );
}
