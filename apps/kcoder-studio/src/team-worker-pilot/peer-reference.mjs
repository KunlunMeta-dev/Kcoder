// Operator configuration only. Never populate these fields from a client request.
function check(ok) {
  if (!ok) throw Error('PILOT_DISABLED');
}
const hex = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const id = (s) => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(s);
const exact = (o, keys) =>
  o &&
  typeof o === 'object' &&
  !Array.isArray(o) &&
  Object.keys(o).length === keys.length &&
  keys.every((k) => Object.hasOwn(o, k));

export function peerReference() {
  const raw = process.env.KCODER_TEAM_WORKER_PEER;
  check(raw && raw.length <= 4096, 'PILOT_DISABLED');
  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch {
    throw Error('PILOT_DISABLED');
  }
  check(
    exact(cfg, [
      'targetId',
      'targetRevision',
      'targetPlatform',
      'expectedNativeSha256',
      'workerId',
      'artifact',
      'epoch',
    ]) &&
      cfg.targetPlatform === 'linux' &&
      id(cfg.targetId) &&
      id(cfg.workerId) &&
      hex(cfg.targetRevision) &&
      hex(cfg.expectedNativeSha256) &&
      hex(cfg.artifact) &&
      Number.isSafeInteger(cfg.epoch) &&
      cfg.epoch > 0,
    'PILOT_DISABLED',
  );
  return Object.freeze(cfg);
}
