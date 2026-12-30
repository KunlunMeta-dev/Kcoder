import type { TeamAttempt } from "./generated/contracts";
export function validExecutionObservation(attempt: TeamAttempt): boolean;
import type { TeamGraph, TeamExecutorView } from "./generated/contracts";
export function validExecutorPreview(
  graph: TeamGraph,
  view: unknown,
): view is TeamExecutorView;
