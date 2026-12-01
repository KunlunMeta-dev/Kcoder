import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { localModelPaths } from './paths.mjs';
import { createSettingsStore, normalizeRuntimeMirror, normalizeRuntimeMirrors, validateSettingsPatch } from './settings-store.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-local-settings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = localModelPaths({ desktopRoot: join(root, 'desktop'), cacheRoot: join(root, 'cache') });
  return { root, paths, store: createSettingsStore({ paths }) };
}

test('defaults apply when the file is absent and the default directory is not pinned', async t => {
  const { store, paths } = await fixture(t);
  const { state, settings } = await store.read();
  assert.equal(state, 'absent');
  assert.deepEqual(settings, {
    version: 1, revision: 0, modelsDirectory: null, downloadSource: 'auto', idleUnloadMinutes: 30,
    maxLoadedModels: 1, runtimeMirrors: [], modelsDirectoryResidue: null,
  });
  assert.deepEqual(store.effectiveModelsDirectory(settings), { path: paths.defaultModelsDir, origin: 'default' });
});

test('pinDefault records the absolute default once', async t => {
  const { store, paths } = await fixture(t);
  const pinned = await store.pinDefault();
  assert.deepEqual(pinned.modelsDirectory, { path: paths.defaultModelsDir, origin: 'default-pinned' });
  assert.equal(pinned.revision, 1);
  assert.equal((await store.pinDefault()).revision, 1);
  assert.deepEqual(store.effectiveModelsDirectory(pinned), { path: paths.defaultModelsDir, origin: 'default-pinned' });
});

test('IPC patches accept only the documented keys and require a revision', async t => {
  const { store } = await fixture(t);
  const next = await store.update({ downloadSource: 'modelscope', idleUnloadMinutes: 0 }, { expectedRevision: 0 });
  assert.equal(next.downloadSource, 'modelscope');
  assert.equal(next.idleUnloadMinutes, 0);
  await assert.rejects(store.update({ idleUnloadMinutes: 5 }, { expectedRevision: 0 }), { code: 'LOCAL_MODEL_REVISION_CONFLICT' });
  assert.throws(() => store.update({ idleUnloadMinutes: 5 }), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  for (const patch of [
    { modelsDirectory: { path: '/x', origin: 'user' } }, { maxLoadedModels: 2 }, { idleUnloadMinutes: 10 },
    { downloadSource: 'github' }, {}, { modelsDirectoryResidue: null }, { runtimeMirrors: 'https://a.example' },
  ]) {
    assert.throws(() => validateSettingsPatch(patch), { code: 'LOCAL_MODEL_INVALID_REQUEST' }, JSON.stringify(patch));
  }
});

test('runtime mirrors are https base URLs without credentials, query or fragment', () => {
  assert.equal(normalizeRuntimeMirror('https://Mirror.Example.com/llama.cpp/releases/'), 'https://mirror.example.com/llama.cpp/releases');
  assert.equal(normalizeRuntimeMirror('https://mirror.example.com:8443'), 'https://mirror.example.com:8443');
  assert.deepEqual(normalizeRuntimeMirrors(['https://a.example/x/', 'https://a.example/x', 'https://b.example']), ['https://a.example/x', 'https://b.example']);
  for (const value of [
    'http://a.example', 'https://user:pass@a.example', 'https://user@a.example', 'https://a.example/?x=1', 'https://a.example/#f',
    'ftp://a.example', 'not a url', '', `https://a.example/${'x'.repeat(520)}`, 'https://a.example/a b', 42,
  ]) {
    assert.throws(() => normalizeRuntimeMirror(value), { code: 'LOCAL_MODEL_INVALID_REQUEST' }, String(value));
  }
  assert.throws(() => normalizeRuntimeMirrors(Array.from({ length: 9 }, (_, index) => `https://m${index}.example`)), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
});

test('mirror updates persist normalized values', async t => {
  const { store, paths } = await fixture(t);
  await store.update({ runtimeMirrors: ['https://M.example/base/', 'https://m.example/base'] }, { expectedRevision: 0 });
  const saved = JSON.parse(await readFile(paths.settingsFile, 'utf8'));
  assert.deepEqual(saved.runtimeMirrors, ['https://m.example/base']);
});

test('internal directory and residue setters validate their input', async t => {
  const { store, root } = await fixture(t);
  const residue = { path: join(root, 'old'), bytes: 30, files: [{ relativePath: 'o/r/a.gguf', size: 10 }, { relativePath: 'o/r/b.gguf', size: 20 }] };
  const moved = await store.setModelsDirectory({ path: join(root, 'new'), origin: 'user' }, { expectedRevision: 0, residue });
  assert.deepEqual(moved.modelsDirectory, { path: join(root, 'new'), origin: 'user' });
  assert.deepEqual(moved.modelsDirectoryResidue, residue);
  assert.throws(() => store.setResidue({ ...residue, bytes: 31 }, { expectedRevision: 1 }), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  assert.throws(() => store.setResidue({ ...residue, files: [{ relativePath: '../x.gguf', size: 30 }] }, { expectedRevision: 1 }), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  assert.throws(() => store.setModelsDirectory({ path: 'relative', origin: 'user' }, { expectedRevision: 1 }), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  assert.throws(() => store.setModelsDirectory({ path: join(root, 'x'), origin: 'default' }, { expectedRevision: 1 }), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  const cleared = await store.setResidue(null, { expectedRevision: 1 });
  assert.equal(cleared.modelsDirectoryResidue, null);
  assert.deepEqual(cleared.modelsDirectory, moved.modelsDirectory);
});

test('unknown keys or unnormalized values in the file make it unreadable, not overwritten', async t => {
  const { store, paths } = await fixture(t);
  await mkdir(paths.root, { recursive: true });
  for (const doc of [
    { version: 1, revision: 2, futureKey: true },
    { version: 1, revision: 2, runtimeMirrors: ['https://A.example/'] },
    { version: 1, revision: 2, modelsDirectory: { path: '/x', origin: 'default' } },
  ]) {
    const text = JSON.stringify(doc);
    await writeFile(paths.settingsFile, text);
    assert.equal((await store.read()).state, 'unreadable');
    await assert.rejects(store.update({ downloadSource: 'auto' }, { expectedRevision: 2 }), { code: 'LOCAL_MODEL_BUSY' });
    assert.equal(await readFile(paths.settingsFile, 'utf8'), text);
  }
  // Older v1 files missing newer keys read with defaults.
  await writeFile(paths.settingsFile, JSON.stringify({ version: 1, revision: 3, downloadSource: 'huggingface' }));
  const { state, settings } = await store.read();
  assert.equal(state, 'ok');
  assert.equal(settings.downloadSource, 'huggingface');
  assert.deepEqual(settings.runtimeMirrors, []);
});
