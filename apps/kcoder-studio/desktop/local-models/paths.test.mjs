import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  assertNoSymlinkComponents, checkWindowsPathLength, isInside, isOwnedRelativePath, localModelPaths,
  ownedModelRelativePath, resolveOwnedPath, samePath,
} from './paths.mjs';

// Layout rows of design §2.2 (legacy and unified defaults per OS).
const LAYOUTS = [
  {
    name: 'windows legacy', platform: 'win32',
    desktopRoot: 'C:\\Users\\name\\AppData\\Roaming\\kcoder-studio', cacheRoot: 'C:\\Users\\name\\.config\\kcoder\\tmp',
    models: 'C:\\Users\\name\\.config\\kcoder\\tmp\\local-models\\models',
    runtimes: 'C:\\Users\\name\\.config\\kcoder\\tmp\\local-models\\runtimes',
    settings: 'C:\\Users\\name\\AppData\\Roaming\\kcoder-studio\\local-models\\settings.json',
  },
  {
    name: 'windows unified', platform: 'win32',
    desktopRoot: 'C:\\Users\\name\\.config\\kcoder\\studio\\desktop', cacheRoot: 'C:\\Users\\name\\AppData\\Local\\kcoder\\cache',
    models: 'C:\\Users\\name\\AppData\\Local\\kcoder\\cache\\local-models\\models',
    runtimes: 'C:\\Users\\name\\AppData\\Local\\kcoder\\cache\\local-models\\runtimes',
    settings: 'C:\\Users\\name\\.config\\kcoder\\studio\\desktop\\local-models\\settings.json',
  },
  {
    name: 'linux legacy', platform: 'linux',
    desktopRoot: '/home/u/.config/kcoder-studio', cacheRoot: '/home/u/.config/kcoder/tmp',
    models: '/home/u/.config/kcoder/tmp/local-models/models',
    runtimes: '/home/u/.config/kcoder/tmp/local-models/runtimes',
    settings: '/home/u/.config/kcoder-studio/local-models/settings.json',
  },
  {
    name: 'linux unified', platform: 'linux',
    desktopRoot: '/home/u/.config/kcoder/studio/desktop', cacheRoot: '/home/u/.cache/kcoder',
    models: '/home/u/.cache/kcoder/local-models/models',
    runtimes: '/home/u/.cache/kcoder/local-models/runtimes',
    settings: '/home/u/.config/kcoder/studio/desktop/local-models/settings.json',
  },
  {
    name: 'macos legacy', platform: 'darwin',
    desktopRoot: '/Users/u/Library/Application Support/kcoder-studio', cacheRoot: '/Users/u/.config/kcoder/tmp',
    models: '/Users/u/.config/kcoder/tmp/local-models/models',
    runtimes: '/Users/u/.config/kcoder/tmp/local-models/runtimes',
    settings: '/Users/u/Library/Application Support/kcoder-studio/local-models/settings.json',
  },
  {
    name: 'macos unified', platform: 'darwin',
    desktopRoot: '/Users/u/.config/kcoder/studio/desktop', cacheRoot: '/Users/u/Library/Caches/kcoder',
    models: '/Users/u/Library/Caches/kcoder/local-models/models',
    runtimes: '/Users/u/Library/Caches/kcoder/local-models/runtimes',
    settings: '/Users/u/.config/kcoder/studio/desktop/local-models/settings.json',
  },
];

for (const layout of LAYOUTS) {
  test(`resolves the ${layout.name} layout`, () => {
    const paths = localModelPaths({ desktopRoot: layout.desktopRoot, cacheRoot: layout.cacheRoot, platform: layout.platform });
    assert.equal(paths.defaultModelsDir, layout.models);
    assert.equal(paths.runtimesDir, layout.runtimes);
    assert.equal(paths.settingsFile, layout.settings);
    assert.equal(paths.storageCacheRoot, layout.cacheRoot);
    assert.ok(paths.registryFile.endsWith(layout.platform === 'win32' ? 'local-models\\registry.json' : 'local-models/registry.json'));
    assert.ok(paths.settingsLock.endsWith('settings.lock'));
    assert.ok(paths.registryLock.endsWith('registry.lock'));
    assert.ok(paths.endpointPortFile.endsWith('endpoint-port'));
    assert.ok(paths.downloadsDir.startsWith(paths.cacheRoot));
    assert.ok(paths.runDir.startsWith(paths.root) && paths.logsDir.startsWith(paths.root));
    assert.ok(Object.isFrozen(paths));
  });
}

test('rejects relative or missing storage roots', () => {
  assert.throws(() => localModelPaths({ desktopRoot: 'relative', cacheRoot: '/c', platform: 'linux' }), /LOCAL_MODEL_INVALID_REQUEST/);
  assert.throws(() => localModelPaths({ desktopRoot: '/d', platform: 'linux' }), /LOCAL_MODEL_INVALID_REQUEST/);
  assert.throws(() => localModelPaths({ desktopRoot: '/d', cacheRoot: 'C:\\x', platform: 'linux' }), /LOCAL_MODEL_INVALID_REQUEST/);
});

test('builds owned relative paths from sanitized components', () => {
  assert.equal(ownedModelRelativePath({ owner: 'ggml-org', repo: 'Qwen3.5-4B-GGUF', file: 'Qwen3.5-4B-Q4_K_M.gguf' }),
    'ggml-org/Qwen3.5-4B-GGUF/Qwen3.5-4B-Q4_K_M.gguf');
  assert.equal(ownedModelRelativePath({ owner: 'o', repo: 'r', file: 'a/b/c/model.GGUF' }), 'o/r/a/b/c/model.GGUF');
  const rejected = [
    { owner: 'o', repo: 'r', file: 'a/b/c/d/model.gguf' },
    { owner: 'o', repo: 'r', file: '../model.gguf' },
    { owner: 'o', repo: 'r', file: 'a//model.gguf' },
    { owner: 'o', repo: 'r', file: './model.gguf' },
    { owner: 'o', repo: 'r', file: 'model.bin' },
    { owner: 'o', repo: 'r', file: 'my model.gguf' },
    { owner: 'o', repo: 'r', file: 'a\\b.gguf' },
    { owner: '.kcoder-partial', repo: 'r', file: 'm.gguf' },
    { owner: 'o', repo: 'r.', file: 'm.gguf' },
    { owner: 'CON', repo: 'r', file: 'm.gguf' },
    { owner: 'o', repo: 'r', file: `${'a'.repeat(124)}.gguf` },
    { owner: '', repo: 'r', file: 'm.gguf' },
    { owner: 'o', repo: '..', file: 'm.gguf' },
  ];
  for (const input of rejected) assert.throws(() => ownedModelRelativePath(input), /LOCAL_MODEL_PATH_UNSAFE/, JSON.stringify(input));
  assert.equal(ownedModelRelativePath({ owner: 'o', repo: 'r', file: `${'a'.repeat(123)}.gguf` }).length, 4 + 128);
  assert.equal(isOwnedRelativePath('o/r/m.gguf'), true);
  assert.equal(isOwnedRelativePath('o/m.gguf'), false);
  assert.equal(isOwnedRelativePath('/o/r/m.gguf'), false);
  assert.equal(resolveOwnedPath('D:\\Models', 'o/r/m.gguf', { platform: 'win32' }), 'D:\\Models\\o\\r\\m.gguf');
  assert.throws(() => resolveOwnedPath('/m', 'o/../m.gguf', { platform: 'linux' }), /LOCAL_MODEL_PATH_UNSAFE/);
});

test('applies the Windows MAX_PATH boundary in UTF-16 units without a \\\\?\\ exemption', () => {
  const exact = `C:\\${'a'.repeat(256)}`;
  assert.equal(exact.length, 259);
  assert.equal(checkWindowsPathLength(exact), true);
  assert.equal(checkWindowsPathLength(`${exact}b`), false);
  assert.equal(checkWindowsPathLength(`\\\\?\\${exact}`), true);
  assert.equal(checkWindowsPathLength(`\\\\?\\${exact}b`), false);
  assert.equal(checkWindowsPathLength(`\\\\?\\UNC\\server\\share\\${'a'.repeat(244)}`), true);
  assert.equal(checkWindowsPathLength(`\\\\?\\UNC\\server\\share\\${'a'.repeat(245)}`), false);
  // An astral character occupies two UTF-16 units.
  assert.equal(checkWindowsPathLength(`C:\\${'a'.repeat(254)}😀`), true);
  assert.equal(checkWindowsPathLength(`C:\\${'a'.repeat(255)}😀`), false);
  assert.equal(checkWindowsPathLength(`C:\\Users\\张三\\${'a'.repeat(247)}`), true);
  assert.equal(checkWindowsPathLength(`/${'a'.repeat(400)}`, { platform: 'linux' }), true);
});

test('checks containment with platform case rules', () => {
  assert.equal(isInside('/a/b', '/a/b/c', { platform: 'linux' }), true);
  assert.equal(isInside('/a/b', '/a/b', { platform: 'linux' }), false);
  assert.equal(isInside('/a/b', '/a/b', { platform: 'linux', allowEqual: true }), true);
  assert.equal(isInside('/a/b', '/a/bc', { platform: 'linux' }), false);
  assert.equal(isInside('/a/b', '/a/b/..x', { platform: 'linux' }), true);
  assert.equal(isInside('/a/b', '/a/b/../c', { platform: 'linux' }), false);
  assert.equal(isInside('/A/b', '/a/b/c', { platform: 'linux' }), false);
  assert.equal(isInside('/A/b', '/a/b/c', { platform: 'darwin' }), true);
  assert.equal(isInside('C:\\Models', 'c:\\models\\x', { platform: 'win32' }), true);
  assert.equal(isInside('C:\\Models', 'D:\\Models\\x', { platform: 'win32' }), false);
  assert.equal(samePath('C:\\Models\\', 'c:\\models', { platform: 'win32' }), true);
});

test('rejects symbolic links below the trusted root', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-local-models-paths-'));
  try {
    await mkdir(join(root, 'real', 'repo'), { recursive: true });
    await symlink(join(root, 'real'), join(root, 'link'));
    await assertNoSymlinkComponents(join(root, 'real', 'repo', 'm.gguf'), { stopAt: root });
    await assertNoSymlinkComponents(join(root, 'missing', 'x', 'm.gguf'), { stopAt: root });
    await assert.rejects(assertNoSymlinkComponents(join(root, 'link', 'repo', 'm.gguf'), { stopAt: root }), { code: 'LOCAL_MODEL_PATH_UNSAFE' });
    await assert.rejects(assertNoSymlinkComponents('/elsewhere/m.gguf', { stopAt: root }), { code: 'LOCAL_MODEL_PATH_UNSAFE' });
    // The trusted root itself may be a link.
    await assertNoSymlinkComponents(join(root, 'link', 'repo'), { stopAt: join(root, 'link') });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
