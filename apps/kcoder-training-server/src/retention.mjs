/** Raw retention is disabled unless the operator explicitly configures a day count. */
export async function applyRetention(pool, days = 0) {
  if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Error('INVALID_RETENTION_DAYS');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`UPDATE team_training_samples SET payload=NULL,erased_at=clock_timestamp(),erasure_reason='expired'
      WHERE id IN (SELECT id FROM team_training_samples WHERE payload IS NOT NULL AND expires_at <= now()
        ORDER BY expires_at LIMIT 5000 FOR UPDATE SKIP LOCKED)`);
    const expired = await client.query("DELETE FROM experience_transfers WHERE state='receiving' AND updated_at<now()-interval '24 hours'");
    let samples = 0, events = 0;
    if (days > 0) {
      // Keep small identity receipts so an old offline retry cannot resurrect expired data.
      const oldSamples = (await client.query(`SELECT id FROM conversation_training_records
        WHERE received_at<now()-$1*interval '1 day' ORDER BY received_at LIMIT 5000 FOR UPDATE`, [days])).rows.map(row => row.id);
      await client.query(`INSERT INTO training_sample_receipts(id,payload_sha256,received_at,writer_id)
        SELECT id,payload_sha256,received_at,writer_id FROM conversation_training_records WHERE id=ANY($1::uuid[]) ON CONFLICT(id) DO NOTHING`, [oldSamples]);
      samples = (await client.query('DELETE FROM conversation_training_records WHERE id=ANY($1::uuid[])', [oldSamples])).rowCount;
      const oldEvents = (await client.query(`SELECT id FROM experience_events
        WHERE received_at<now()-$1*interval '1 day' ORDER BY received_at LIMIT 5000 FOR UPDATE`, [days])).rows.map(row => row.id);
      await client.query(`INSERT INTO experience_event_receipts(id,payload_sha256,received_at,writer_id)
        SELECT id,payload_sha256,received_at,writer_id FROM experience_events WHERE id=ANY($1::uuid[]) ON CONFLICT(id) DO NOTHING`, [oldEvents]);
      events = (await client.query('DELETE FROM experience_events WHERE id=ANY($1::uuid[])', [oldEvents])).rowCount;
    }
    await client.query('COMMIT');
    return { enabled: days > 0, retentionDays: days, deletedSamples: samples, deletedEvents: events,
      expiredIncompleteTransfers: expired.rowCount, batchLimit: 5000 };
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
