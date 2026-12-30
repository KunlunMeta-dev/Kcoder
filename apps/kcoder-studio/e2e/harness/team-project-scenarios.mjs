import { deliveryCheck } from './team-delivery-check.mjs';
import { workspaceProtectionCheck } from './team-workspace-protection.mjs';
import { workspaceApprovalCheck } from './team-workspace-approval.mjs';

export const desktopScenarios = new Map([
  ['new-project-desktop', 'new-project'],
  ['workspace-project-desktop', 'workspace-project'],
  ['workspace-independent-desktop', 'workspace-disconnect'],
  ['workspace-independent-approval', 'workspace-disconnect'],
  ['workspace-quit-desktop', 'workspace-disconnect'],
  ['new-project-parallel-desktop', 'new-project-parallel'],
  ['project-desktop', 'project-only'],
  ['capacity-desktop', 'capacity-local'],
  ['feedback-desktop', 'feedback-case'],
  ['library-desktop', 'library-scopes'],
  ['combined-desktop', 'combined-kept'],
]);

export function workspaceCheck(scenario) {
  if (scenario === 'workspace-approval') return workspaceApprovalCheck();
  return deliveryCheck(scenario) ?? workspaceProtectionCheck(scenario);
}
