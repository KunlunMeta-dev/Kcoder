import type { TeamPeerRequest, TeamPeerView } from "./generated/contracts";
export function validPeerRequest(value: unknown): value is TeamPeerRequest;
export function validPeerView(
  request: unknown,
  response: unknown,
): response is TeamPeerView;
