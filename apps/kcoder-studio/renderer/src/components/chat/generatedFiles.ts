import { relativeWorkspaceFilePath, resolveWorkspaceFilePath } from '@/lib/workspace-file-path'
import { sameWorkspacePath, workspacePathKey } from '@/lib/workspace-path-identity'
import type { RuntimeTaskAddress, TurnFileChangesSummary } from '@/types/api'
import type { WorkbenchMessage } from '@/types/workbench'
import { normalizeReviewEvidence } from '../../../../shared/reviewEvidence'
import { normalizeTurnFileCapture } from '../../../../shared/turnFileCapture'
import { getFileInputPath, isCommandToolName, isFileCreateToolName, isFileEditToolName, isPatchApplyToolName } from './blocks/toolBlockKinds'
import type { TurnProcessPresentation } from './turnProcessPresentation'

const deliverable = /\.(?:html?|xhtml|pdf|docx?|pptx?|xlsx?|odt|ods|odp|csv|tsv|epub|png|jpe?g|gif|webp|svg|mp[34]|wav|webm|zip|7z)$/i

export interface GeneratedFile {
  name: string
  path: string
  relative: string
  size?: number
}

export interface GeneratedFileGroup {
  owner: { deviceId: string; workspacePath: string }
  files: GeneratedFile[]
}

function workspaceFile(root: string, input: string, size?: number): GeneratedFile | undefined {
  if (!input || input.length > 4096 || input !== input.trim() || /\p{Cc}/u.test(input) ||
    input.split(/[\\/]/).includes('..') || /[\\/]$/.test(input)) return
  const path = resolveWorkspaceFilePath(root, input)
  if (!path) return
  const relative = relativeWorkspaceFilePath(root, path)
  if (!relative || relative.includes(':')) return
  const name = relative.split('/').at(-1)
  if (name) return { name, relative, path, size }
}

export function generatedFiles(summary: TurnFileChangesSummary | null | undefined): GeneratedFile[] {
  if (!summary || summary.status !== 'active' || !summary.device_id || !summary.workspace_path) return []
  const unique = new Map<string, GeneratedFile>()
  for (const file of summary.files) {
    if (file.change_type === 'deleted' || (file.change_type !== 'created' && !deliverable.test(file.path))) continue
    const output = workspaceFile(summary.workspace_path, file.path, file.size_bytes)
    if (output) unique.set(workspacePathKey(output.path), output)
  }
  return [...unique.values()]
}

function nativeWriter(name: string, allowCommand = false) {
  const tool = name.trim().toLowerCase().replace(/^functions\./, '')
  return !tool.includes('.') && !tool.includes('__') &&
    (isFileCreateToolName(tool) || isFileEditToolName(tool) || (allowCommand && isCommandToolName(tool)))
}

function collectGroup(parts: WorkbenchMessage[], target?: RuntimeTaskAddress): GeneratedFileGroup | undefined {
  const summary = parts.findLast(m => m.fileChanges)?.fileChanges
  if (summary && (summary.status !== 'active' || (target && (summary.device_id !== target.deviceId ||
    (target.workspacePath && !sameWorkspacePath(target.workspacePath, summary.workspace_path)))))) return
  const deviceId = summary?.device_id ?? target?.deviceId
  const root = summary?.workspace_path ?? target?.workspacePath
  if (!deviceId || !root) return
  const files = new Map(generatedFiles(summary).map(file => [workspacePathKey(file.path), file]))
  const captured = new Set<string>()
  for (const item of summary?.files ?? []) {
    for (const path of [item.path, item.old_path]) {
      const file = path && workspaceFile(root, path)
      if (file) captured.add(workspacePathKey(file.path))
    }
  }
  const add = (path: string, size?: number) => {
    const file = workspaceFile(root, path, size)
    if (!file) return
    const key = workspacePathKey(file.path)
    if (!captured.has(key) && (!files.has(key) || size !== undefined)) files.set(key, file)
  }

  // Read receipts also contain artifact hashes. Only write receipts and passed
  // output declarations establish that this attempt produced a file.
  for (const message of parts) {
    const binding = { threadId: target?.threadId ?? undefined, turnId: message.turnId ?? undefined, attemptId: message.attemptId }
    const capture = normalizeTurnFileCapture(message.fileChangesCapture, binding)
    if (message.fileChangesCapture && !capture) return
    if (summary && capture && (capture.artifactId !== summary.artifact_id ||
      (capture.state !== 'changed' && capture.state !== 'partial'))) return
    const review = normalizeReviewEvidence(message.reviewEvidence, binding)
    if ((message.reviewEvidence && !review) || review?.state === 'interrupted' || capture?.state === 'cancelled') return
    for (const receipt of review?.observations ?? []) {
      if (receipt.outcome !== 'recorded' || receipt.toolFailed !== false ||
          (receipt.process && (receipt.process.signal != null || receipt.process.exitCode !== 0))) continue
      if (nativeWriter(receipt.toolName, true)) {
        for (const output of receipt.artifacts) add(output.path)
      }
      for (const entry of receipt.validation?.entries ?? []) {
        if (entry.status === 'passed') add(entry.path, entry.sizeBytes ?? undefined)
      }
    }
  }
  // Older runtimes only persisted completed tool blocks. A patch input can
  // also name deletions, so it needs a receipt or a captured change.
  if (!parts.some(m => m.reviewEvidence)) {
    for (const message of parts) {
      for (const block of message.blocks ?? []) {
        if (block.type !== 'tool' || block.status !== 'done' || block.toolOutput == null ||
          !nativeWriter(block.toolName) || isPatchApplyToolName(block.toolName)) continue
        const path = getFileInputPath(block)
        if (path) add(path)
      }
    }
  }
  if (files.size) return { owner: { deviceId, workspacePath: root }, files: [...files.values()] }
}

/** Tool receipts and the final answer can be on different rows of one folded process. */
export function generatedFileGroups(
  messages: WorkbenchMessage[],
  presentations: Map<string, TurnProcessPresentation>,
  target?: RuntimeTaskAddress,
): Map<string, GeneratedFileGroup> {
  const groups = new Map<string, WorkbenchMessage[]>()
  for (const message of messages) {
    if (message.role !== 'assistant' || message.peerAgent !== undefined || message.status !== 'done' ||
      message.runtimeStatus === 'cancelled' || message.error ||
      (!message.fileChanges && !message.reviewEvidence && !message.fileChangesCapture && !message.blocks?.length)) continue
    const process = presentations.get(message.id)
    if (process && process.status !== 'completed') continue
    const owner = process?.finalMessageId ?? process?.ownerMessageId ?? message.id
    const parts = groups.get(owner)
    if (parts) parts.push(message)
    else groups.set(owner, [message])
  }
  const outputs = new Map<string, GeneratedFileGroup>()
  for (const [owner, parts] of groups) {
    const group = collectGroup(parts, target)
    if (group) outputs.set(owner, group)
  }
  return outputs
}
