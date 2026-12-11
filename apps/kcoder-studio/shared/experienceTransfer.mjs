export const MAX_DIRECT_UPLOAD_BYTES = 2 * 1024 * 1024;
export const MAX_LOGICAL_UPLOAD_BYTES = 32 * 1024 * 1024;
export const UPLOAD_CHUNK_BYTES = 512 * 1024;
export const MAX_CHUNK_REQUEST_BYTES = 768 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const transferIdValid = value => typeof value === 'string' && uuid.test(value);

export function normalizeTransferChunk(value) {
  if (!value || value.schemaVersion !== 1 || !transferIdValid(value.id) || !transferIdValid(value.recordId)
      || !['conversation', 'events'].includes(value.kind) || !/^[a-f0-9]{64}$/.test(value.payloadSha256 ?? '')
      || !Number.isSafeInteger(value.totalBytes) || value.totalBytes <= 0 || value.totalBytes > MAX_LOGICAL_UPLOAD_BYTES
      || !Number.isSafeInteger(value.totalChunks) || value.totalChunks !== Math.ceil(value.totalBytes / UPLOAD_CHUNK_BYTES)
      || !Number.isSafeInteger(value.index) || value.index < 0 || value.index >= value.totalChunks
      || typeof value.data !== 'string' || value.data.length > Math.ceil(UPLOAD_CHUNK_BYTES / 3) * 4
      || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.data)) throw new Error('INVALID_TRANSFER_CHUNK');
  return { schemaVersion: 1, id: value.id, recordId: value.recordId, kind: value.kind,
    payloadSha256: value.payloadSha256, totalBytes: value.totalBytes,
    totalChunks: value.totalChunks, index: value.index, data: value.data };
}
