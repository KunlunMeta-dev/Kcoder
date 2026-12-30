import type { TeamGraph, TeamLibraryPage } from "./generated/contracts";
export const TEAM_OUTPUT_MAX_BYTES: number;
export function validLibraryRequest(method: string, params: unknown): boolean;
export function validLibraryResponse(
  params: unknown,
  graph: TeamGraph | undefined,
  page: unknown,
  now?: number,
): page is TeamLibraryPage;
