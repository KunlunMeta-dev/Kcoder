import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

const digest = value => createHash('sha256').update(value).digest('hex');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const validToken = value => typeof value === 'string' && /^kcu_v1_[a-f0-9]{64}$/.test(value);
const limited = () => { throw new Error('WRITER_CAPACITY_REACHED'); };

/** Anonymous installation enrollment grants ingestion only, not user/client authenticity. */
export class InstallationWriters {
  constructor(pool, key) { this.pool = pool; this.key = key; this.minute = 0; this.sources = new Map(); this.registrations = 0; this.writes = new Map(); this.writeCount = 0; }
  checkRate(request, writer) {
    const minute = Math.floor(Date.now() / 60000);
    if (minute !== this.minute) { this.minute = minute; this.sources.clear(); this.writes.clear(); this.registrations = 0; this.writeCount = 0; }
    if (writer) {
      const count = this.writes.get(writer) ?? 0;
      if (count >= 120 || this.writeCount >= 1200 || (this.writes.size >= 10000 && !this.writes.has(writer))) limited();
      this.writes.set(writer, count + 1); this.writeCount++; return;
    }
    let source = request.socket.remoteAddress ?? 'unknown';
    if (['127.0.0.1','::1','::ffff:127.0.0.1'].includes(source)) {
      const forwarded = String(request.headers['x-forwarded-for'] ?? '').split(',').at(-1)?.trim();
      if (isIP(forwarded ?? '')) source = forwarded;
    }
    const count = this.sources.get(source) ?? 0;
    if (count >= 10 || this.registrations >= 120 || (this.sources.size >= 2048 && !this.sources.has(source))) limited();
    this.sources.set(source, count + 1); this.registrations++;
  }
  async register(input) {
    if (!input || input.schemaVersion !== 1 || !uuid.test(input.id ?? '') || !/^[a-f0-9]{64}$/.test(input.nonce ?? '')
      || Object.keys(input).some(key => !['schemaVersion','id','nonce'].includes(key))) throw new Error('INVALID_WRITER_REGISTRATION');
    const nonceHash = digest(input.nonce), token = 'kcu_v1_' + createHmac('sha256', this.key)
      .update(JSON.stringify(['kcoder.training.writer.v1', input.id, nonceHash])).digest('hex');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(827431903)');
      const old = (await client.query('SELECT nonce_sha256,revoked FROM training_installation_writers WHERE id=$1', [input.id])).rows[0];
      if (old) {
        if (old.revoked || !timingSafeEqual(Buffer.from(old.nonce_sha256,'hex'), Buffer.from(nonceHash,'hex')))
          throw new Error('WRITER_IDENTITY_CONFLICT');
        await client.query('UPDATE training_installation_writers SET token_sha256=$2 WHERE id=$1', [input.id,digest(token)]);
      } else {
        if ((await client.query('SELECT count(*)::int AS count FROM training_installation_writers')).rows[0].count >= 10000) limited();
        await client.query('INSERT INTO training_installation_writers(id,nonce_sha256,token_sha256) VALUES($1,$2,$3)', [input.id,nonceHash,digest(token)]);
      }
      await client.query('COMMIT');
      return { id: input.id, token, scope: 'write' };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  async authorize(value) {
    if (!validToken(value)) return null;
    return (await this.pool.query('SELECT id FROM training_installation_writers WHERE token_sha256=$1 AND NOT revoked', [digest(value)])).rows[0]?.id ?? null;
  }
}
