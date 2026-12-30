import type { TeamGraph, TeamSiteView } from "./generated/contracts";
export function validSiteRequest(request: unknown, change: boolean): boolean;
export function validSiteResponse(
  request: unknown,
  graph: TeamGraph,
  view: unknown,
): view is TeamSiteView;
export function validTerminalClaim(request: unknown, result: unknown): boolean;
