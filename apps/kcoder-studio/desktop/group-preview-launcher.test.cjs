const assert = require('node:assert/strict');
const test = require('node:test');
const { resolve, join } = require('node:path');
const { createPreviewEnvironment } = require('./group-preview-launcher.cjs');

test('portable preview uses its own binaries and retains the existing preview data location', () => {
  const root = resolve('owned-preview');
  const local = resolve('owned-local-data');
  const env = createPreviewEnvironment(root, {
    LOCALAPPDATA: local, PATH: 'retained-path',
    KCODER_CONFIG_DIR: 'another-profile', KCODER_STUDIO_KCODER_BIN: 'another-binary',
    KCODER_STUDIO_REMOTE_GATEWAY: 'another-gateway', ELECTRON_RUN_AS_NODE: '1',
  });
  assert.equal(env.KCODER_CONFIG_DIR, join(local, 'KCoder Studio Group Chat Preview', 'profile'));
  assert.equal(env.KCODER_STUDIO_KCODER_BIN, join(root, 'bin', 'kcoder.exe'));
  assert.equal(env.KCODER_STUDIO_WEB_ROOT, join(root, 'apps', 'kcoder-studio', 'renderer', 'dist'));
  assert.equal(env.KCODER_STUDIO_HOST, '127.0.0.1');
  assert.equal(env.PATH, 'retained-path');
  assert.equal(env.KCODER_STUDIO_REMOTE_GATEWAY, undefined);
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
});

test('owned acceptance can isolate every mutable preview directory without changing defaults', () => {
  const root = resolve('owned-preview');
  const data = resolve('owned-acceptance-data');
  const env = createPreviewEnvironment(root, { KCODER_GROUP_PREVIEW_DATA_DIR: data });
  assert.equal(env.KCODER_CONFIG_DIR, join(data, 'profile'));
  assert.equal(env.KCODER_STUDIO_DESKTOP_USER_DATA_DIR, join(data, 'studio'));
  assert.equal(env.KCODER_STUDIO_WORKSPACE, join(data, 'workspace'));
  assert.equal(env.KCODER_GROUP_PREVIEW_DATA_DIR, undefined);
  assert.throws(() => createPreviewEnvironment(root, { KCODER_GROUP_PREVIEW_DATA_DIR: 'relative' }), /absolute/);
  assert.throws(() => createPreviewEnvironment('relative', {}), /absolute/);
  assert.throws(() => createPreviewEnvironment(root, {}), /local application data/);
});
