import type { GatewayProfile, KCoderServer } from "@/gateway/types";
import { TaskRuntime, type StagedAttachment } from "@/runtime/task-runtime";
import type { SourceAgentQuestionRouteFocus } from "@/features/interaction-inbox/locator";
import { type WorkspaceViewState } from "@/storage/workspace-preferences";

export interface AttachmentAsset {
  uri: string;
  name: string;
  mimeType?: string | null;
  size?: number | null;
  blob?: Blob;
  base64?: string | null;
}

export type ComposerStagedAttachment = StagedAttachment & {
  localPreviewUri?: string;
  ownsLocalPreviewUri?: boolean;
};

export type AgentPanelProps = {
  task: TaskRuntime;
  profile?: GatewayProfile;
  server?: KCoderServer;
  bottomInset: number;
  demo: boolean;
  initialDraft?: string;
  initialDraftAttachments?: WorkspaceViewState["composerAttachments"];
  initialQueuedMessages?: WorkspaceViewState["queuedMessages"];
  initialFailedSubmissions?: WorkspaceViewState["failedSubmissions"];
  interactionRouteSourceAgentFocus?: SourceAgentQuestionRouteFocus | null;
  onDraftChange?(value: string | undefined): void | Promise<void>;
  onDraftAttachmentsChange?(value: WorkspaceViewState["composerAttachments"]): void | Promise<void>;
  onQueuedMessagesChange?(
    value: WorkspaceViewState["queuedMessages"],
  ): void | Promise<void>;
  onFailedSubmissionsChange?(
    value: WorkspaceViewState["failedSubmissions"],
  ): void | Promise<void>;
  onQueueCommit?(
    value: Pick<WorkspaceViewState, "queuedMessages" | "failedSubmissions">,
  ): void | Promise<void>;
  onTurnPreferencesChange?(
    model: string,
    reasoningEffort?: string,
  ): void | Promise<void>;
  onOpenFile(link: string): boolean;
  onOpenChanges(): void;
};
