import type {
  TeamWorkspaceEvidence,
  TeamWorkspaceRule,
} from '../../../../../shared/generated/contracts'

export type DeliveryObservation = TeamWorkspaceEvidence
type Fields = Pick<TeamWorkspaceRule, 'file' | 'command'>
export type DeliveryDraft = Map<string, Fields>

const encoder = new TextEncoder()
const validField = (value: string, limit: number) =>
  !/\p{Cc}/u.test(value) && encoder.encode(value).length <= limit

// Only the host can check workspace containment and attest to a command receipt.
export function deliveryRules(nodes: { nodeId: string }[], draft: DeliveryDraft) {
  const rules: TeamWorkspaceRule[] = []
  const errors = new Map<string, { file: boolean; command: boolean }>()
  for (const { nodeId } of nodes) {
    const fields = draft.get(nodeId)
    if (!fields) continue
    const file = fields.file?.trim()
    const command = fields.command?.trim()
    if (!file && !command) continue
    const invalidFile =
      !!file &&
      (!validField(file, 1024) ||
        file.includes(':') ||
        file.split(/[\\/]/).some(part => !part || part === '.' || part === '..'))
    const invalidCommand = !!command && !validField(command, 512)
    if (invalidFile || invalidCommand)
      errors.set(nodeId, { file: invalidFile, command: invalidCommand })
    rules.push({ nodeId, ...(file && { file }), ...(command && { command }) })
  }
  return { rules, errors }
}

export function deliveryIssue(check?: DeliveryObservation) {
  switch (check?.status) {
    case undefined:
    case 'pending':
    case 'verified':
      return undefined
    case 'file_missing':
    case 'file_changed':
    case 'unverifiable':
      return 'recheck'
    default:
      return 'review'
  }
}
