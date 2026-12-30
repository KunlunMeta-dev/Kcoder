import type { TeamGraph, TeamCapacityView } from "./generated/contracts";
export function validTeamCapacity(
  graph: TeamGraph | undefined,
  value: unknown,
): value is TeamCapacityView;
