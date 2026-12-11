import { sha256 } from '@noble/hashes/sha2.js'
import { normalizeTrainingRecord } from '../../../../shared/conversationTraining.mjs'
import { normalizeExperienceBatch } from '../../../../shared/experienceTelemetry.mjs'
import type { UploadKind } from './ExperienceOutboxStore.ts'

export interface PreparedUpload { id: string; kind: UploadKind; bytes: ArrayBuffer; sha256: string }
export function prepareUploadInline(kind: UploadKind, input: unknown): PreparedUpload {
  const normalized = kind === 'conversation' ? normalizeTrainingRecord(input) : normalizeExperienceBatch(input)
  const bytes = new TextEncoder().encode(JSON.stringify(normalized))
  const digest = Array.from(sha256(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
  return { id: normalized.id, kind, bytes: bytes.buffer as ArrayBuffer, sha256: digest }
}
