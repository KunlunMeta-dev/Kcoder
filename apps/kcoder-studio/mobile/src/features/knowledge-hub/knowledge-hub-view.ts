import type { KnowledgeHubFailure, KnowledgeHubRequestFence } from "../../../../shared/knowledgeHubLogic";
import type { MobileKnowledgeHubApi } from "./knowledge-hub-api";

export type CheckRewriteDeployment = (connectionId: string, revision: number, manual?: boolean) => Promise<KnowledgeHubFailure | null | undefined>;

/** What every view of one connection and workspace needs to issue fenced reads. */
export interface KnowledgeHubViewContext {
  api: MobileKnowledgeHubApi;
  serverId: string;
  connectionId: string;
  connectionRevision: number;
  workspaceId: string;
  targetName: string;
  /** A fence for one request issued now; results echoing another scope are discarded. */
  fence: () => KnowledgeHubRequestFence;
  /** Report a failure that may mean the connection projection changed on the target. */
  onFailure: (failure: KnowledgeHubFailure) => void;
}
