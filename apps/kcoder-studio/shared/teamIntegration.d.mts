import type {
  TeamGraph,
  TeamIntegrationCandidate,
} from "./generated/contracts";
export function validCandidate(
  graph: TeamGraph,
  candidate: unknown,
  preview?: boolean,
): candidate is TeamIntegrationCandidate;
export function validIntegrationRequest(
  method: string,
  params: unknown,
): boolean;
export function validIntegrationResponse(
  method: string,
  params: unknown,
  reply: unknown,
): boolean;
