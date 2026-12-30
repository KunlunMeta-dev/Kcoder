import type { TeamAssignmentRequest, TeamAssignmentView } from './generated/contracts';
export function validAssignmentRequest(value: unknown): value is TeamAssignmentRequest;
export function validAssignmentView(request: unknown, response: unknown): response is TeamAssignmentView;
