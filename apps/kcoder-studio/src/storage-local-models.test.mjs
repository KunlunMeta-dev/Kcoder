import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import { resolveStoragePaths } from './storage-paths.mjs';
import { LOCAL_MODEL_DESKTOP_DIRECTORY, LOCAL_MODEL_STORAGE_LEAVES, classifyLocalModelStoragePath,
  localModelStoragePaths } from './storage-local-models.mjs';

const rustSource = await readFile(new URL('../../../crates/kcoder_config/src/storage/local_models.rs',
  import.meta.url), 'utf8');

test('leaf names and owners match the Rust storage classification', () => {
  assert.deepEqual(LOCAL_MODEL_STORAGE_LEAVES.map(leaf => leaf.name), ['runtimes', 'downloads', 'models']);
  for (const leaf of LOCAL_MODEL_STORAGE_LEAVES) {
    const declared = new RegExp(`name:\\s*"${leaf.name}",\\s*owner:\\s*"${leaf.owner}",`);
    assert.match(rustSource, declared, leaf.name);
    assert.equal(leaf.copy, 'exclude');
    assert(Object.isFrozen(leaf));
  }
  assert.equal(LOCAL_MODEL_STORAGE_LEAVES.find(leaf => leaf.name === 'models').cleanup, 'refuse-while-configured');
  assert.match(rustSource, /pub const LOCAL_MODELS_DIRECTORY: &str = "local-models";/);
  assert.match(rustSource, /pub const LOCAL_MODELS_SETTINGS_FILE: &str = "settings\.json";/);
  assert.equal(LOCAL_MODEL_DESKTOP_DIRECTORY.copy, 'copy');
});

const layouts = [
  {
    name: 'linux legacy', platform: 'linux', paths: posix, home: '/home/fixture', record: null,
    expected: { cache: '/home/fixture/.config/kcoder/tmp/local-models',
      desktop: '/home/fixture/platform/kcoder-studio/local-models' },
  },
  {
    name: 'linux unified', platform: 'linux', paths: posix, home: '/home/fixture',
    record: { version: 1, revision: 1, dataRoot: '/home/fixture/.config/kcoder', cacheRoot: '/home/fixture/.cache/kcoder' },
    expected: { cache: '/home/fixture/.cache/kcoder/local-models',
      desktop: '/home/fixture/.config/kcoder/studio/desktop/local-models' },
  },
  {
    name: 'macos unified', platform: 'darwin', paths: posix, home: '/Users/fixture',
    record: { version: 1, revision: 1, dataRoot: '/Users/fixture/.config/kcoder',
      cacheRoot: '/Users/fixture/Library/Caches/kcoder' },
    expected: { cache: '/Users/fixture/Library/Caches/kcoder/local-models',
      desktop: '/Users/fixture/.config/kcoder/studio/desktop/local-models' },
  },
  {
    name: 'windows legacy', platform: 'win32', paths: win32, home: 'C:\\Users\\fixture', record: null,
    expected: { cache: 'C:\\Users\\fixture\\.config\\kcoder\\tmp\\local-models',
      desktop: 'C:\\Users\\fixture\\platform\\kcoder-studio\\local-models' },
  },
  {
    name: 'windows unified', platform: 'win32', paths: win32, home: 'C:\\Users\\fixture',
    record: { version: 1, revision: 1, dataRoot: 'C:\\Users\\fixture\\.config\\kcoder',
      cacheRoot: 'C:\\Users\\fixture\\AppData\\Local\\kcoder\\cache' },
    expected: { cache: 'C:\\Users\\fixture\\AppData\\Local\\kcoder\\cache\\local-models',
      desktop: 'C:\\Users\\fixture\\.config\\kcoder\\studio\\desktop\\local-models' },
  },
];

for (const layout of layouts) {
  test(`local-model paths follow resolved roots: ${layout.name}`, () => {
    const { platform, paths, home, record, expected } = layout;
    const resolved = resolveStoragePaths({ home, platform, record, consumer: 'desktop',
      platformConfig: paths.join(home, 'platform') });
    const local = localModelStoragePaths(resolved, { platform });
    assert.equal(local.cacheDirectory, expected.cache);
    assert.equal(local.runtimesDirectory, paths.join(expected.cache, 'runtimes'));
    assert.equal(local.downloadsDirectory, paths.join(expected.cache, 'downloads'));
    assert.equal(local.defaultModelsDirectory, paths.join(expected.cache, 'models'));
    assert.equal(local.desktopDirectory, expected.desktop);
    assert.equal(local.settingsFile, paths.join(expected.desktop, 'settings.json'));
    assert(Object.isFrozen(local));

    const runtime = paths.join(expected.cache, 'runtimes', 'b12774-cpu', 'llama-server');
    const classified = classifyLocalModelStoragePath(resolved, runtime, { platform });
    assert.equal(classified.leaf.owner, 'local-model-runtimes');
    assert.equal(classified.relative, paths.join('b12774-cpu', 'llama-server'));
    const models = classifyLocalModelStoragePath(resolved, local.defaultModelsDirectory, { platform });
    assert.equal(models.leaf.owner, 'local-model-files');
    assert.equal(models.relative, '');
    const settings = classifyLocalModelStoragePath(resolved, local.settingsFile, { platform });
    assert.equal(settings.root, 'desktopRoot');
    assert.equal(settings.leaf.class, 'persistent-business-data');
    for (const unrelated of [paths.join(expected.cache, 'registry.json'), paths.join(expected.cache, 'models-old'),
      paths.join(resolved.cacheRoot, 'browser-cache'), paths.join(expected.cache, 'runtimes', '..', 'x')]) {
      assert.equal(classifyLocalModelStoragePath(resolved, unrelated, { platform }), null, unrelated);
    }
  });
}

test('windows classification ignores case and invalid roots fail closed', () => {
  const roots = { cacheRoot: 'C:\\Cache', desktopRoot: 'C:\\Desktop' };
  const classified = classifyLocalModelStoragePath(roots, 'c:\\cache\\LOCAL-MODELS\\Models\\a.gguf', { platform: 'win32' });
  assert.equal(classified.leaf.name, 'models');
  assert.equal(classifyLocalModelStoragePath({ cacheRoot: '/c', desktopRoot: '/d' }, '/c/local-models/Models',
    { platform: 'linux' }), null);
  assert.throws(() => localModelStoragePaths({ cacheRoot: 'relative', desktopRoot: '/d' }, { platform: 'linux' }),
    { code: 'LOCAL_MODEL_PATH_UNSAFE' });
  assert.throws(() => classifyLocalModelStoragePath({ cacheRoot: '/c', desktopRoot: '/d' }, 'relative',
    { platform: 'linux' }), { code: 'LOCAL_MODEL_PATH_UNSAFE' });
});
