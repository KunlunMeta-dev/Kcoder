import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { verifyGroupPreview } from './package-group-preview.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const required = [
  'bin/kcoder.exe', 'bin/kcoder-process-supervisor.exe', 'bin/kcoder_process_supervisor.dll',
  'bin/kcoder-native-image.node', 'electron/electron.exe', 'launcher/start.cjs',
  'apps/kcoder-studio/desktop/main.mjs', 'apps/kcoder-studio/dev-server.mjs',
  'apps/kcoder-studio/renderer/dist/index.html', '启动KCoder.cmd',
];

async function fixture(t) {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, 'kcoder-preview-inventory-'));
  t.after(async () => {
    assert.equal(dirname(root), parent);
    await rm(root, { recursive: true, force: true });
  });
  const files = [];
  for (const path of required) {
    const bytes = Buffer.from(`Fixture resource: ${path}`);
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), bytes);
    files.push({ path, bytes: bytes.length, sha256: digest(bytes) });
  }
  const build = Buffer.from(JSON.stringify({
    status: 'PACKAGED_PREVIEW', kind: 'windows-group-chat-preview-portable',
    nativeWindowsComponentImage: {
      programSha256: files.find(row => row.path === 'bin/kcoder.exe').sha256,
      addonSha256: files.find(row => row.path === 'bin/kcoder-native-image.node').sha256,
    },
  }));
  await writeFile(join(root, 'preview-build.json'), build);
  files.push({ path: 'preview-build.json', bytes: build.length, sha256: digest(build) });
  const manifest = { schemaVersion: 1, files };
  const pin = async () => {
    const bytes = Buffer.from(JSON.stringify(manifest));
    await writeFile(join(root, 'files.sha256.json'), bytes);
    return digest(bytes);
  };
  return { root, manifest, pin, sha256: await pin() };
}

test('portable inventory verifies the exact pinned file set and Native identities', async t => {
  const input = await fixture(t);
  const verified = await verifyGroupPreview(input.root, input.sha256);
  assert.equal(verified.files, required.length + 1);
  assert.equal(verified.manifestSha256, input.sha256);
});

test('portable inventory rejects same-length corruption, missing files and extra files', async t => {
  for (const mode of ['corrupt', 'missing', 'extra']) {
    await t.test(mode, async child => {
      const input = await fixture(child);
      const path = join(input.root, 'launcher/start.cjs');
      if (mode === 'corrupt') {
        const bytes = await readFile(path);
        bytes[0] ^= 1;
        await writeFile(path, bytes);
      } else if (mode === 'missing') await rm(path);
      else await writeFile(join(input.root, 'unexpected.txt'), 'extra');
      await assert.rejects(verifyGroupPreview(input.root, input.sha256), /changed|missing/);
    });
  }
});

test('portable inventory requires an external manifest pin before trusting its contents', async t => {
  const input = await fixture(t);
  await assert.rejects(verifyGroupPreview(input.root, undefined), /hash is required/);
  input.manifest.files.pop();
  await input.pin();
  await assert.rejects(verifyGroupPreview(input.root, input.sha256), /manifest changed/);
});

test('portable inventory rejects traversal, private paths and Windows case aliases', async t => {
  for (const path of ['../escape', 'C:/escape', 'folder\\escape', '.kcoder/settings.json', 'BIN/KCODER.EXE']) {
    await t.test(path, async child => {
      const input = await fixture(child);
      input.manifest.files.push({ path, bytes: 0, sha256: digest('') });
      await assert.rejects(verifyGroupPreview(input.root, await input.pin()), /Unsafe preview/);
    });
  }
});
