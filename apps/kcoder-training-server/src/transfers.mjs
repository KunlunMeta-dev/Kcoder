import { createHash } from 'node:crypto';
import { normalizeTransferChunk, UPLOAD_CHUNK_BYTES } from '../../kcoder-studio/shared/experienceTransfer.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const conflict = () => { throw new Error('TRAINING_RECORD_CONFLICT'); };

export async function putTransferChunk(pool, input, writerId = null) {
  const part = normalizeTransferChunk(input), bytes = Buffer.from(part.data, 'base64');
  if (bytes.toString('base64') !== part.data || bytes.length !== Math.min(UPLOAD_CHUNK_BYTES, part.totalBytes - part.index * UPLOAD_CHUNK_BYTES))
    throw new Error('INVALID_TRANSFER_CHUNK');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let current = (await client.query('SELECT * FROM experience_transfers WHERE id=$1 FOR UPDATE', [part.id])).rows[0];
    if (!current) {
      await client.query('SELECT pg_advisory_xact_lock(827431902)');
      current = (await client.query('SELECT * FROM experience_transfers WHERE id=$1 FOR UPDATE', [part.id])).rows[0];
      if (!current) {
        const count = (await client.query("SELECT count(*)::int AS count FROM experience_transfers WHERE state='receiving'")).rows[0].count;
        if (count >= 128) throw new Error('TRANSFER_BUSY');
        current = (await client.query(`INSERT INTO experience_transfers
          (id,record_id,kind,payload_sha256,total_bytes,total_chunks,writer_id) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [part.id,part.recordId,part.kind,part.payloadSha256,part.totalBytes,part.totalChunks,writerId])).rows[0];
      }
    }
    if ((writerId && current.writer_id !== writerId) || current.record_id !== part.recordId || current.kind !== part.kind || current.payload_sha256 !== part.payloadSha256
      || current.total_bytes !== part.totalBytes || current.total_chunks !== part.totalChunks) conflict();
    if (current.state !== 'committed') {
      const sha = digest(bytes);
      const inserted = await client.query(`INSERT INTO experience_transfer_chunks(transfer_id,chunk_index,payload_sha256,payload)
        VALUES($1,$2,$3,$4) ON CONFLICT(transfer_id,chunk_index) DO NOTHING RETURNING chunk_index`, [part.id,part.index,sha,bytes]);
      if (!inserted.rowCount) {
        const old = (await client.query('SELECT payload_sha256 FROM experience_transfer_chunks WHERE transfer_id=$1 AND chunk_index=$2', [part.id,part.index])).rows[0];
        if (old?.payload_sha256 !== sha) conflict();
      }
      await client.query('UPDATE experience_transfers SET updated_at=now() WHERE id=$1', [part.id]);
    }
    await client.query('COMMIT');
    return { id: part.id, index: part.index, payloadSha256: part.payloadSha256, committed: current.state === 'committed' };
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

export async function transferStatus(pool, id, writerId = null) {
  const current = (await pool.query('SELECT * FROM experience_transfers WHERE id=$1 AND ($2::uuid IS NULL OR writer_id=$2)', [id,writerId])).rows[0];
  if (!current) return null;
  const chunks = current.state === 'committed' ? [] : (await pool.query(
    'SELECT chunk_index FROM experience_transfer_chunks WHERE transfer_id=$1 ORDER BY chunk_index', [id])).rows.map(row => row.chunk_index);
  return { id, recordId: current.record_id, payloadSha256: current.payload_sha256, totalBytes: current.total_bytes,
    totalChunks: current.total_chunks, received: chunks, committed: current.state === 'committed', receipt: current.receipt };
}

export async function commitTransfer(store, id, expectedSha, writerId = null) {
  const client = await store.pool.connect();
  try {
    await client.query('BEGIN');
    const current = (await client.query('SELECT * FROM experience_transfers WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!current || (writerId && current.writer_id !== writerId)) throw new Error('TRANSFER_NOT_FOUND');
    if (current.payload_sha256 !== expectedSha) conflict();
    if (current.state === 'committed') { await client.query('COMMIT'); return current.receipt; }
    const chunks = (await client.query('SELECT chunk_index,payload FROM experience_transfer_chunks WHERE transfer_id=$1 ORDER BY chunk_index', [id])).rows;
    if (chunks.length !== current.total_chunks || chunks.some((row, index) => row.chunk_index !== index)) throw new Error('TRANSFER_INCOMPLETE');
    const bytes = Buffer.concat(chunks.map(row => row.payload));
    if (bytes.length !== current.total_bytes || digest(bytes) !== current.payload_sha256) conflict();
    let input;
    try { input = JSON.parse(bytes.toString('utf8')); } catch { throw new Error('INVALID_JSON'); }
    const restricted = value => value != null && Object.hasOwn(value, 'collectionScope') && value.collectionScope !== 'ordinary';
    if (restricted(input) || [input?.events,input?.messages].some(rows => Array.isArray(rows) && rows.some(restricted)))
      throw new Error('INVALID_TRANSFER_CHUNK');
    if (input.id !== current.record_id) conflict();
    const accepted = current.kind === 'conversation' ? await store.put(input, client, writerId) : await store.putEvents(input, client, writerId);
    const receipt = { id, recordId: current.record_id, payloadSha256: current.payload_sha256, committed: true, accepted };
    await client.query("UPDATE experience_transfers SET state='committed',receipt=$2::jsonb,updated_at=now() WHERE id=$1", [id,JSON.stringify(receipt)]);
    await client.query('DELETE FROM experience_transfer_chunks WHERE transfer_id=$1', [id]);
    await client.query('COMMIT');
    return receipt;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
