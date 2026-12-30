import type { TeamGraph } from "./generated/contracts";
export function feedbackSourcePath(path: unknown): path is string;
export function validFeedbackRequest(method: string, params: unknown): boolean;
export function validFeedbackResponse(
  method: string,
  params: unknown,
  graph: TeamGraph | undefined,
  view: unknown,
): boolean;
