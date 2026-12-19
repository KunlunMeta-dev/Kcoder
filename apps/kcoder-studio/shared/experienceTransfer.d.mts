export const MAX_DIRECT_UPLOAD_BYTES: number
export const MAX_LOGICAL_UPLOAD_BYTES: number
export const UPLOAD_CHUNK_BYTES: number
export const MAX_CHUNK_REQUEST_BYTES: number
export function transferIdValid(value: unknown): boolean
export function normalizeTransferChunk(value: unknown): {
  schemaVersion: 1; id: string; recordId: string; kind: 'conversation' | 'events';
  payloadSha256: string; totalBytes: number; totalChunks: number; index: number; data: string;
}
