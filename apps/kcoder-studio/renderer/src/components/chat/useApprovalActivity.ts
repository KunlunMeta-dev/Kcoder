import { createContext, useContext, useLayoutEffect } from 'react'
import { isActiveToolCallStatus } from '@wegent/chat-core'
import type { ProcessingBlock, ToolBlock } from '@/types/workbench'
import type { PermissionApprovalPresentation } from './permissionApprovalPresentation'

export type Approval = { value: PermissionApprovalPresentation; open: () => void }
export type Register = (approval: Approval) => () => void
export const RegisterApproval = createContext<Register | null>(null)
export const PendingApprovals = createContext<readonly Approval[]>([])

export function useApprovalCard(value: PermissionApprovalPresentation | undefined, open: () => void) {
  const register = useContext(RegisterApproval)
  const { kind, operation, callId, subtaskId, subject } = value ?? {}
  useLayoutEffect(() => {
    if (!register || !kind || !subtaskId) return
    return register({ value: { kind, operation, callId, subtaskId, subject: subject ?? null, input: null, reason: null }, open })
  }, [register, kind, operation, callId, subtaskId, subject, open])
}

function matches(block: ToolBlock, approval: PermissionApprovalPresentation) {
  if (!isActiveToolCallStatus(block.status) || block.subtaskId !== approval.subtaskId) return false
  if (approval.callId) return block.id === approval.callId
  if (!approval.subject) return false
  if (approval.kind === 'command') return block.toolInput?.command === approval.subject
  if (approval.kind === 'file_change')
    return (block.toolInput?.file_path ?? block.toolInput?.path) === approval.subject
  return false
}

export function usePendingApproval(blocks: readonly ProcessingBlock[]) {
  const approvals = useContext(PendingApprovals)
  return approvals.find(item => blocks.some(block => block.type === 'tool' && matches(block, item.value)))
}
