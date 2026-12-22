import { channelMessagePreview } from './presentation.mjs';

export const CHANNEL_INBOX_ITEM_LIMIT = 32;
export const CHANNEL_INBOX_SOURCE_LIMIT = 40;
export const CHANNEL_INBOX_CLIENT_ID = /^channel-[a-f0-9]{64}$/;
const BINDING_LIMIT = 32;
const states = "'pending','running','unknown'";
const scope = ['serverId', 'workspacePath', 'threadId', 'loginOwner', 'accountPrincipalId'];
const exactTarget = column => scope.map(key => `json_extract(${column}, '$.${key}') IS ?`).join(' AND ');
const targetValues = target => scope.map(key => target[key] ?? null);

export const CHANNEL_INBOX_STATUS_INDEXES = `
  CREATE INDEX bindings_target_lookup ON bindings(${scope.map(key => `json_extract(target, '$.${key}')`).join(',')});
  CREATE INDEX inbox_active_binding ON inbox(chat_id,binding_revision) WHERE state IN (${states});`;

export function channelInputPhase(state, result) {
  const turnId = result?.turnId ?? result?.id;
  const accepted = typeof turnId === 'string' && turnId.length > 0;
  if (accepted && (state === 'running' || state === 'unknown' && result.status === 'running')) return 'running';
  return state === 'unknown' ? 'unknown' : 'queued';
}

/** Bound each indexed chat read and publish only data from one read transaction. */
export function readChannelInbox(db, target, sourceIds = []) {
  if (sourceIds.length > CHANNEL_INBOX_SOURCE_LIMIT || !sourceIds.every(id => CHANNEL_INBOX_CLIENT_ID.test(id)))
    throw new Error('CHANNEL_INBOX_REQUEST_INVALID');
  const values = targetValues(target);
  db.exec('BEGIN');
  try {
    const bindings = db.prepare(`SELECT b.chat_id,b.target,b.revision,c.platform
      FROM bindings b JOIN chats ON chats.id=b.chat_id JOIN connections c ON c.id=chats.connection_id
      WHERE ${exactTarget('b.target')} AND c.retired=0 LIMIT ?`).all(...values, BINDING_LIMIT + 1);
    const recent = db.prepare(`SELECT rowid AS sequence,id,state,
      json_extract(result,'$.status') AS result_status,
      coalesce(json_extract(result,'$.turnId'),json_extract(result,'$.id')) AS turn_id,
      substr(json_extract(event,'$.text'),1,160) AS preview,
      json_extract(event,'$.receivedAtMs') AS received_at
      FROM inbox WHERE chat_id=? AND binding_revision=? AND target=? AND state IN (${states})
      ORDER BY rowid LIMIT ?`);
    const rows = bindings.slice(0, BINDING_LIMIT).flatMap(binding => recent
      .all(binding.chat_id, binding.revision, binding.target, CHANNEL_INBOX_ITEM_LIMIT + 1)
      .map(row => ({ ...row, platform: binding.platform })));
    rows.sort((left, right) => left.sequence - right.sequence);
    const items = rows.slice(0, CHANNEL_INBOX_ITEM_LIMIT).map(row => ({
      id: `channel-${row.id}`,
      platform: row.platform,
      preview: channelMessagePreview({ text: row.preview }).text,
      receivedAtMs: Number.isSafeInteger(row.received_at) && row.received_at >= 0 ? row.received_at : null,
      state: channelInputPhase(row.state, { turnId: row.turn_id, status: row.result_status }),
    }));
    const sources = sourceIds.length ? db.prepare(`SELECT i.id,c.platform FROM inbox i
      JOIN chats ON chats.id=i.chat_id JOIN connections c ON c.id=chats.connection_id
      WHERE i.id IN (${sourceIds.map(() => '?').join(',')}) AND ${exactTarget('i.target')}
        AND (i.state IN ('failed','completed') OR (i.state IN ('running','unknown')
          AND (json_type(i.result,'$.turnId')='text' OR json_type(i.result,'$.id')='text')))`)
      .all(...sourceIds.map(id => id.slice('channel-'.length)), ...values)
      .map(row => ({ id: `channel-${row.id}`, platform: row.platform })) : [];
    db.exec('COMMIT');
    return { items, sources, hasMore: rows.length > CHANNEL_INBOX_ITEM_LIMIT || bindings.length > BINDING_LIMIT };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
