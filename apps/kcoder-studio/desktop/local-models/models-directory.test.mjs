import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createModelsDirectoryOps, ownedFiles, usedBytes } from './models-directory.mjs';
import { localModelPaths } from './paths.mjs';
import { createRegistryStore, fileIdentity } from './registry-store.mjs';
import { createSettingsStore } from './settings-store.mjs';

const NOW = '2026-11-27T00:00:00.000Z';
const ALPHA = 'ggml-org/Alpha-GGUF/alpha-Q4_K_M.gguf';
const BETA = 'ggml-org/Beta-GGUF/sub/beta-Q4_K_M.gguf';
const GAMMA = 'someone/Gamma-GGUF/gamma.gguf';
const sha = data => createHash('sha256').update(data).digest('hex');
const exdevFs = { ...nodeFs, link: async () => { throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }); } };

function fakeHashing() {
  const calls = { hashFile: [], incremental: 0 };
  return {
    calls,
    async hashFile(path, { onProgress } = {}) {
      calls.hashFile.push(path);
      const data = await readFile(path);
      onProgress?.(data.length);
      return { sha256: sha(data), bytes: data.length };
    },
    createIncrementalHasher() {
      calls.incremental += 1;
      const hash = createHash('sha256');
      return { update(chunk) { hash.update(chunk); }, async digest() { return hash.digest('hex'); }, abort() {} };
    },
  };
}

const CAPABILITIES = { text: true, tools: false, vision: false, reasoning: false, structured_output: false };

async function ownedRecord(id, directory, relativePath, content, { sha256 } = {}) {
  const absolute = join(directory, ...relativePath.split('/'));
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content);
  return {
    id, source: 'custom', catalogId: null, displayName: id, ownership: 'owned',
    files: [{
      role: 'model', name: relativePath.split('/').at(-1), relativePath, path: null, size: Buffer.byteLength(content),
      sha256: sha256 ?? sha(content), identity: fileIdentity(await stat(absolute, { bigint: true })), verifiedAt: NOW,
    }],
    origin: { kind: 'huggingface', repo: relativePath.split('/').slice(0, 2).join('/'), revision: 'c'.repeat(40) },
    capabilities: CAPABILITIES, contextTokens: 32768, maxOutputTokens: 8192, architecture: 'dense', quantization: 'Q4_K_M', license: null,
    registration: { recorded: false, endpoint: null, recordedAt: null }, createdAt: NOW,
  };
}

async function fixture(t, { fs = nodeFs, statfs, now, isPidAlive, models = [['alpha', ALPHA, 'alpha weights']] } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kcoder-models-dir-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = localModelPaths({ desktopRoot: join(root, 'desktop'), cacheRoot: join(root, 'cache') });
  const settingsStore = createSettingsStore({ paths });
  const registryStore = createRegistryStore({ paths });
  await settingsStore.pinDefault();
  const from = paths.defaultModelsDir;
  for (const [id, relativePath, content, options] of models) {
    await registryStore.upsertModel(await ownedRecord(id, from, relativePath, content, options));
  }
  const importPath = join(root, 'lmstudio', 'import.gguf');
  await mkdir(dirname(importPath), { recursive: true });
  await writeFile(importPath, 'imported');
  await registryStore.upsertModel({
    ...(await ownedRecord('lm-import', join(root, 'scratch'), 'x/y/import.gguf', 'imported')),
    source: 'imported', ownership: 'referenced', origin: { kind: 'local', repo: null, revision: null },
    files: [{ role: 'model', name: 'import.gguf', relativePath: null, path: importPath, size: 8, sha256: sha('imported'), identity: fileIdentity(await stat(importPath, { bigint: true })), verifiedAt: NOW }],
  });
  const target = join(root, 'target');
  await mkdir(target);
  const hashing = fakeHashing();
  const events = [];
  const make = (extra = {}) => createModelsDirectoryOps({
    paths, settingsStore, registryStore, hashing, fs,
    statfs: statfs ?? (async () => ({ bavail: 1_000_000, bsize: 1_000_000 })),
    stopAllUsers: async () => { events.push('stop'); },
    blockLaunches: () => { events.push('block'); return () => events.push('unblock'); },
    ...(now ? { now } : {}), ...(isPidAlive ? { isPidAlive } : {}), ...extra,
  });
  return { root, paths, settingsStore, registryStore, from, target, hashing, events, importPath, ops: make(), make };
}

async function exists(path) {
  try { await stat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function modelFile(registryStore, id) {
  return (await registryStore.read()).registry.models.find(model => model.id === id).files[0];
}

test('move on one volume links files, commits settings and leaves no residue', async t => {
  const f = await fixture(t);
  const preview = await f.ops.preview({ mode: 'move', to: f.target });
  assert.equal(preview.mode, 'move');
  assert.equal(preview.from, f.from);
  assert.equal(preview.to, f.target);
  assert.deepEqual(preview.matched, [{ modelId: 'alpha', name: 'alpha-Q4_K_M.gguf', size: 13 }]);
  assert.deepEqual(preview.missing, []);
  assert.deepEqual(preview.conflicts, []);
  assert.equal(preview.requiredBytes, 14 + 1024 ** 3);
  assert.equal(preview.freeBytes, 1e12);
  assert.equal(preview.pathTooLong, false);

  const progress = [];
  const result = await f.ops.apply(preview.token, { onProgress: event => progress.push(event) });
  assert.equal(result.mode, 'move');
  assert.equal(result.linked, 1);
  assert.equal(result.copied, 0);
  assert.deepEqual(f.events, ['block', 'stop', 'unblock']);
  assert.ok(progress.length > 0);
  const moved = join(f.target, ...ALPHA.split('/'));
  assert.equal(await readFile(moved, 'utf8'), 'alpha weights');
  assert.equal(await exists(join(f.from, ...ALPHA.split('/'))), false);
  assert.deepEqual(result.settings.modelsDirectory, { path: f.target, origin: 'user' });
  assert.equal(result.settings.modelsDirectoryResidue, null);
  assert.deepEqual((await modelFile(f.registryStore, 'alpha')).identity, fileIdentity(await stat(moved, { bigint: true })));
  assert.equal((await modelFile(f.registryStore, 'lm-import')).path, f.importPath);
  assert.equal(await readFile(f.importPath, 'utf8'), 'imported');
  assert.equal(f.hashing.calls.incremental, 0);
  assert.equal(result.lock.locked, false);
  assert.equal(await exists(join(f.target, '.kcoder-models.lock')), true);
  await result.lock.release();
  assert.equal(await exists(join(f.target, '.kcoder-models.lock')), false);
});

test('cross-volume move copies with verification, records residue and deletes only recorded files', async t => {
  const f = await fixture(t, { fs: exdevFs });
  const preview = await f.ops.preview({ mode: 'move', to: f.target });
  const result = await f.ops.apply(preview.token);
  await result.lock.release();
  assert.equal(result.copied, 1);
  assert.equal(f.hashing.calls.incremental, 1);
  assert.equal(await readFile(join(f.target, ...ALPHA.split('/')), 'utf8'), 'alpha weights');
  assert.equal(await readFile(join(f.from, ...ALPHA.split('/')), 'utf8'), 'alpha weights');
  assert.deepEqual(await readdir(join(f.target, '.kcoder-partial')), []);
  assert.deepEqual(result.settings.modelsDirectoryResidue, { path: f.from, bytes: 13, files: [{ relativePath: ALPHA, size: 13 }] });

  // Moving again is refused until the residue is resolved.
  await assert.rejects(f.ops.preview({ mode: 'move', to: f.root }), { code: 'LOCAL_MODEL_INVALID_REQUEST' });

  await writeFile(join(f.from, 'ggml-org', 'notes.txt'), 'user data');
  await assert.rejects(f.ops.deleteResidue({ confirmPath: join(f.root, 'wrong') }), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  await assert.rejects(f.ops.deleteResidue({ confirmPath: f.from, extra: true }), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  const deleted = await f.ops.deleteResidue({ confirmPath: f.from });
  assert.deepEqual(deleted.deleted, [ALPHA]);
  assert.deepEqual(deleted.skipped, []);
  assert.equal(deleted.settings.modelsDirectoryResidue, null);
  assert.equal(await exists(join(f.from, 'ggml-org', 'Alpha-GGUF')), false);
  assert.equal(await readFile(join(f.from, 'ggml-org', 'notes.txt'), 'utf8'), 'user data');
  assert.equal(await readFile(join(f.target, ...ALPHA.split('/')), 'utf8'), 'alpha weights');
  await assert.rejects(f.ops.deleteResidue({ confirmPath: f.from }), { code: 'LOCAL_MODEL_NOT_FOUND' });
});

test('residue files that changed since the move are skipped, not deleted', async t => {
  const f = await fixture(t, { fs: exdevFs });
  const result = await f.ops.apply((await f.ops.preview({ mode: 'move', to: f.target })).token);
  await result.lock.release();
  await writeFile(join(f.from, ...ALPHA.split('/')), 'user replaced this file');
  const deleted = await f.ops.deleteResidue({ confirmPath: f.from });
  assert.deepEqual(deleted.skipped, [ALPHA]);
  assert.equal(await readFile(join(f.from, ...ALPHA.split('/')), 'utf8'), 'user replaced this file');
});

test('a checksum mismatch during copy commits nothing and cleans its own partial file', async t => {
  const f = await fixture(t, { fs: exdevFs, models: [['alpha', ALPHA, 'alpha weights', { sha256: 'f'.repeat(64) }]] });
  const preview = await f.ops.preview({ mode: 'move', to: f.target });
  await assert.rejects(f.ops.apply(preview.token), { code: 'LOCAL_MODEL_CHECKSUM_MISMATCH' });
  assert.equal(await exists(join(f.target, ...ALPHA.split('/'))), false);
  assert.deepEqual(await readdir(join(f.target, '.kcoder-partial')), []);
  assert.equal(await exists(join(f.target, '.kcoder-models.lock')), false);
  assert.equal(await readFile(join(f.from, ...ALPHA.split('/')), 'utf8'), 'alpha weights');
  const { settings } = await f.settingsStore.read();
  assert.deepEqual(settings.modelsDirectory, { path: f.from, origin: 'default-pinned' });
  assert.deepEqual(f.events, ['block', 'stop', 'unblock']);
});

test('tokens are single-use, expire after 10 minutes and are bound to revisions', async t => {
  let clock = 1_800_000_000_000;
  const f = await fixture(t, { now: () => clock });
  const expired = await f.ops.preview({ mode: 'move', to: f.target });
  clock += 10 * 60 * 1000 + 1;
  await assert.rejects(f.ops.apply(expired.token), { code: 'LOCAL_MODEL_TOKEN_EXPIRED' });
  await assert.rejects(f.ops.apply('not-a-token'), { code: 'LOCAL_MODEL_TOKEN_EXPIRED' });

  const stale = await f.ops.preview({ mode: 'move', to: f.target });
  const { settings } = await f.settingsStore.read();
  await f.settingsStore.update({ downloadSource: 'modelscope' }, { expectedRevision: settings.revision });
  await assert.rejects(f.ops.apply(stale.token), { code: 'LOCAL_MODEL_REVISION_CONFLICT' });
  await assert.rejects(f.ops.apply(stale.token), { code: 'LOCAL_MODEL_TOKEN_EXPIRED' });
  assert.equal(await exists(join(f.target, ...ALPHA.split('/'))), false);
  assert.equal(await exists(join(f.from, ...ALPHA.split('/'))), true);
});

test('preview validates the target directory', async t => {
  const f = await fixture(t);
  await mkdir(join(f.from, 'inside'), { recursive: true });
  for (const to of [join(f.from, 'inside'), dirname(f.from), f.from]) {
    await assert.rejects(f.ops.preview({ mode: 'move', to }), { code: 'LOCAL_MODEL_DIRECTORY_OVERLAP' });
  }
  for (const request of [
    { mode: 'move', to: 'relative/dir' },
    { mode: 'move', to: join(f.root, 'missing') },
    { mode: 'copy', to: f.target },
    { mode: 'move', to: f.target, extra: 1 },
    null,
  ]) {
    await assert.rejects(f.ops.preview(request), { code: 'LOCAL_MODEL_INVALID_REQUEST' }, JSON.stringify(request));
  }
});

test('existing destination files are conflicts and are never replaced', async t => {
  const f = await fixture(t);
  const existing = join(f.target, ...ALPHA.split('/'));
  await mkdir(dirname(existing), { recursive: true });
  await writeFile(existing, 'someone else');
  const preview = await f.ops.preview({ mode: 'move', to: f.target });
  assert.deepEqual(preview.conflicts, [{ name: ALPHA }]);
  await assert.rejects(f.ops.apply(preview.token), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  assert.equal(await readFile(existing, 'utf8'), 'someone else');
});

test('insufficient free space blocks a move', async t => {
  const f = await fixture(t, { statfs: async () => ({ bavail: 1, bsize: 4096 }) });
  const preview = await f.ops.preview({ mode: 'move', to: f.target });
  assert.equal(preview.freeBytes, 4096);
  await assert.rejects(f.ops.apply(preview.token), { code: 'LOCAL_MODEL_DISK_SPACE' });
  assert.deepEqual(f.events, []);
});

test('repoint adopts only size-matched files whose sha256 verifies', async t => {
  const f = await fixture(t, { models: [['alpha', ALPHA, 'alpha weights'], ['beta', BETA, 'beta weights!'], ['gamma', GAMMA, 'gamma']] });
  for (const [relativePath, content] of [[ALPHA, 'alpha weights'], [BETA, 'BETA WEIGHTS!']]) {
    const absolute = join(f.target, ...relativePath.split('/'));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  const betaBefore = await modelFile(f.registryStore, 'beta');
  const preview = await f.ops.preview({ mode: 'repoint', to: f.target });
  assert.deepEqual(preview.matched.map(item => item.modelId), ['alpha', 'beta']);
  assert.deepEqual(preview.missing, [{ modelId: 'gamma', name: 'gamma.gguf' }]);
  assert.equal(preview.requiredBytes, 0);
  const result = await f.ops.apply(preview.token);
  await result.lock.release();
  assert.deepEqual(result.adopted, [{ modelId: 'alpha', name: 'alpha-Q4_K_M.gguf' }]);
  assert.deepEqual(result.missing.map(item => item.modelId).sort(), ['beta', 'gamma']);
  assert.equal(f.hashing.calls.hashFile.length, 2);
  assert.deepEqual(result.settings.modelsDirectory, { path: f.target, origin: 'user' });
  assert.deepEqual((await modelFile(f.registryStore, 'alpha')).identity, fileIdentity(await stat(join(f.target, ...ALPHA.split('/')), { bigint: true })));
  assert.deepEqual(await modelFile(f.registryStore, 'beta'), betaBefore);
  for (const relativePath of [ALPHA, BETA, GAMMA]) assert.equal(await exists(join(f.from, ...relativePath.split('/'))), true);
});

test('instance lock contention, release and stale takeover', async t => {
  const f = await fixture(t);
  const first = await f.ops.acquireInstanceLock(f.target);
  assert.equal(first.locked, false);
  const other = f.make();
  const second = await other.acquireInstanceLock(f.target);
  assert.equal(second.locked, true);
  assert.equal(second.holder.pid, process.pid);
  await assert.rejects(other.preview({ mode: 'move', to: f.target }), { code: 'LOCAL_MODEL_DIRECTORY_LOCKED' });
  await first.release();
  const third = await other.acquireInstanceLock(f.target);
  assert.equal(third.locked, false);
  await third.release();

  const staleDir = join(f.root, 'stale');
  await mkdir(staleDir);
  await writeFile(join(staleDir, '.kcoder-models.lock'), JSON.stringify({ pid: 999_999, host: hostname(), nonce: 'old', createdAtMs: Date.now() - 60_000 }));
  const taker = f.make({ isPidAlive: pid => pid === process.pid });
  const taken = await taker.acquireInstanceLock(staleDir);
  assert.equal(taken.locked, false);
  await taken.release();

  const missing = await f.ops.acquireInstanceLock(join(f.root, 'not-created'));
  assert.equal(missing.missing, true);
  assert.equal(await exists(join(f.root, 'not-created')), false);
  const created = await f.ops.acquireInstanceLock(join(f.root, 'not-created'), { create: true });
  assert.equal(created.locked, false);
  await created.release();
});

test('used bytes and the directory view come from the registry, not a directory walk', async t => {
  const f = await fixture(t);
  const { registry } = await f.registryStore.read();
  const { settings } = await f.settingsStore.read();
  assert.deepEqual(ownedFiles(registry).map(file => file.modelId), ['alpha']);
  assert.equal(usedBytes(registry), 13);
  const view = await f.ops.describe({ settings, registry, locked: false });
  assert.deepEqual(view, {
    path: f.from, origin: 'default-pinned', outsideDefault: false, writable: true, freeBytes: 1e12,
    usedBytes: 13, pathTooLong: false, locked: false, residue: null,
  });
});
