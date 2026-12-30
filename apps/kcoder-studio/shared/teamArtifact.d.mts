import type { TeamArtifactRead, TeamArtifact, TeamGraph } from "./generated/contracts";
export function validArtifactRequest(value: unknown): value is TeamArtifactRead;
export function validArtifactResponse(
  params: unknown,
  reply: unknown,
  hash: (bytes: Uint8Array) => string,
): reply is { graph: TeamGraph; artifact: TeamArtifact };
