// The administrator selects the inventory and roles. Never cache permission
// verdicts, use client-selected hosts, or export this file to Native.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { requireCapturedNativeRemoteSourceClient } from '../remotes/source-client-owner.mjs';

export const ASSIGNMENT = 'teamWorkAssignmentV1';
export const digest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const id = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const count = (value) => Number.isSafeInteger(value) && value > 0 && value <= 1_000_000;
export const exact = (value, keys) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((k) => Object.hasOwn(value, k));
function requirePolicy(value) {
  if (!value) throw Error('ASSIGNMENT_POLICY');
}
function privateConfig(root) {
  requirePolicy(process.platform === 'linux' && root && isAbsolute(root) && realpathSync(root) === root);
  const owned = (stat) => stat.uid === process.geteuid() && !(stat.mode & 0o077);
  const dir = lstatSync(root);
  requirePolicy(dir.isDirectory() && owned(dir));
  const path = join(root, 'team-assignment-pool-v1.json');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    requirePolicy(owned(file) && file.isFile() && file.nlink === 1 && file.size <= 32768);
    const buffer = Buffer.alloc(file.size + 1);
    requirePolicy(readSync(fd, buffer) === file.size);
    const again = lstatSync(path);
    requirePolicy(
      file.ino === again.ino &&
        file.dev === again.dev &&
        file.ctimeMs === again.ctimeMs &&
        owned(again) &&
        again.nlink === 1,
    );
    return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(buffer.subarray(0, file.size)));
  } finally {
    closeSync(fd);
  }
}

const distinct = (v, allowed, max) =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.length <= max &&
  new Set(v).size === v.length &&
  v.every(allowed);

const subjectDigest = (fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

// A second authenticated identity is mandatory for a shared membership list.
// An SSH user label and a browser session id are never membership evidence.
function memberPolicy(cfg, owner, workId) {
  const accounts = cfg.accounts;
  requirePolicy(
    exact(accounts, ['targetId', 'targetRevision', 'expiresAt', 'members']) &&
      cfg.approval &&
      id(accounts.targetId) &&
      digest(accounts.targetRevision) &&
      Number.isSafeInteger(accounts.expiresAt) &&
      accounts.expiresAt > 0 &&
      accounts.expiresAt <= 253402300799 &&
      !cfg.workers.some((w) => w.targetId === accounts.targetId) &&
      accounts.targetId !== cfg.source.targetId &&
      Array.isArray(accounts.members) &&
      accounts.members.length > 0 &&
      accounts.members.length <= 64,
  );
  const identity = owner.assignmentMemberBinding(accounts);
  const issuer = subjectDigest([accounts.targetId, accounts.targetRevision]);
  const people = new Map();
  const now = Math.floor(Date.now() / 1000);
  for (const member of accounts.members) {
    requirePolicy(
      exact(member, ['principalId', 'projects', 'roles', 'expiresAt']) &&
        typeof member.principalId === 'string' &&
        /^[a-zA-Z0-9_.:@-]{1,128}$/.test(member.principalId) &&
        !people.has(member.principalId) &&
        distinct(member.roles, (r) => cfg.roles.includes(r), 5) &&
        member.roles.includes('read') &&
        distinct(member.projects, (p) => cfg.projects.includes(p), 128) &&
        Number.isSafeInteger(member.expiresAt) &&
        member.expiresAt > 0 &&
        member.expiresAt <= accounts.expiresAt,
    );
    people.set(member.principalId, member);
  }
  const member = people.get(identity.principalId);
  requirePolicy(member && member.expiresAt > now && (!workId || member.projects.includes(workId)));
  cfg.roles = member.roles;
  cfg.generation = identity.generation;
  cfg.issuer = issuer;
  cfg.actor = subjectDigest([issuer, member.principalId]);
  cfg.members = accounts.members
    .filter((m) => m.expiresAt > now)
    .map((m) => ({
      actor: subjectDigest([issuer, m.principalId]),
      roles: m.roles,
      projects: m.projects.map(subjectDigest),
    }));
  cfg.workKey = workId ? subjectDigest(workId) : null;
  delete cfg.accounts;
}

export function assignmentPolicy(owner, workId) {
  const { principal, target, workspace } = owner.localPilotBinding();
  const cfg = privateConfig(process.env.KCODER_CONFIG_DIR);
  requirePolicy(
    exact(cfg, [
      'version',
      'source',
      'mode',
      'budget',
      'projectBudget',
      'approval',
      'roles',
      'principal',
      'projects',
      'workers',
      ...(Object.hasOwn(cfg, 'accounts') ? ['accounts'] : []),
    ]) &&
      exact(cfg.source, ['targetId', 'workspace']) &&
      cfg.source.targetId === target &&
      cfg.source.workspace === workspace &&
      cfg.version === 1 &&
      cfg.principal === principal &&
      ['open', 'draining'].includes(cfg.mode) &&
      count(cfg.budget) &&
      count(cfg.projectBudget) &&
      cfg.projectBudget <= cfg.budget &&
      typeof cfg.approval === 'boolean' &&
      distinct(
        cfg.roles,
        (role) => ['read', 'execute', 'approve', 'results', 'manage'].includes(role),
        5,
      ) &&
      cfg.roles.includes('read') &&
      distinct(cfg.projects, id, 128) &&
      (!workId || cfg.projects.includes(workId)) &&
      Array.isArray(cfg.workers) &&
      cfg.workers.length > 0 &&
      cfg.workers.length <= 8 &&
      new Set(cfg.workers.map((w) => w.targetId)).size === cfg.workers.length &&
      new Set(cfg.workers.map((w) => w.workerId)).size === cfg.workers.length,
  );
  // Turning off shared scheduling must retain the exact original route
  // for stop and settlement, without enabling a fresh placement or fetch.
  if (cfg.workers.length > 1 && process.env.KCODER_TEAM_ASSIGNMENT_POOL !== '1') {
    cfg.mode = 'draining';
    cfg.recoveryOnly = true;
  }
  const allowed = owner.currentAllowedServerIds();
  for (const w of cfg.workers) {
    requirePolicy(
      exact(w, [
        'workerId',
        'targetId',
        'targetRevision',
        'targetPlatform',
        'expectedNativeSha256',
        'artifact',
        'epoch',
        'uid',
        'tasks',
        'mode',
        'priceMicros',
      ]) &&
        id(w.workerId) &&
        id(w.targetId) &&
        w.targetPlatform === 'linux' &&
        [w.targetRevision, w.expectedNativeSha256, w.artifact].every(digest) &&
        Number.isSafeInteger(w.epoch) &&
        w.epoch > 0 &&
        Number.isSafeInteger(w.uid) &&
        w.uid >= 0 &&
        w.uid < 2 ** 32 &&
        distinct(w.tasks, (task) => ['text-metrics', 'json-audit'].includes(task), 2) &&
        ['open', 'draining'].includes(w.mode) &&
        (w.priceMicros === null || count(w.priceMicros)),
    );
    w.protocol = 2;
  }
  if (Object.hasOwn(cfg, 'accounts')) memberPolicy(cfg, owner, workId);
  cfg.workers = cfg.workers.filter(
    (w) => allowed.has(w.targetId) && w.targetId !== owner.localPilotBinding().target,
  );
  requirePolicy(cfg.workers.length > 0);
  return cfg;
}

export function canAssign(broker, client, native, expected, workId) {
  if (
    process.env.KCODER_TEAM_PILOT === '0' ||
    process.env.KCODER_TEAM_ASSIGNMENT !== '1' ||
    broker.nativeManagementOnly ||
    broker.targetTransport !== 'local' ||
    client?.channel !== 'runtime' ||
    native?.teamExecutorCodexV1 ||
    native?.teamExecutorClaudeV1 ||
    !client[ASSIGNMENT] ||
    ![
      'teamWorkRunV1',
      'teamWorkReadV1',
      'teamWorkPlanV1',
      'teamWorkReviewV1',
      'teamWorkPrepareV1',
      'teamWorkCreateV1',
      'teamWorkDeferredMembersV1',
      'teamProjectLifecycleV1',
      'teamRunV2',
      'teamRunVerificationV1',
    ].every((k) => native?.[k] === true && client[k] === true)
  )
    return false;
  try {
    const owner = requireCapturedNativeRemoteSourceClient(client.nativeRemoteSourceOwner);
    if (owner.pairedDevice) return false;
    const current = assignmentPolicy(owner, workId);
    return !expected || isDeepStrictEqual(expected, current);
  } catch {
    return false;
  }
}
