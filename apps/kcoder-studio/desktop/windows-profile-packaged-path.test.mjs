import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { finished } from 'node:stream/promises';
import { verifyDesktopEntryClosure } from '../../../scripts/release/desktop-entry-closure.mjs';
import { createHashing, unpackedAsarUrl } from './local-models/hashing.mjs';

test('actual configured Desktop ASAR includes storage selection and the registered-source SID import closure', async t => {
  const studio = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const metadata = JSON.parse(await readFile(join(studio, 'package.json'), 'utf8'));
  const host = createRequire(join(studio, 'package.json'));
  const builder = createRequire(host.resolve('electron-builder'));
  const library = createRequire(builder.resolve('app-builder-lib'));
  const asar = library('@electron/asar');
  const root = await mkdtemp(join(tmpdir(), 'kcoder-windows-profile-asar-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stage = join(root, 'app');
  const copy = async (source, target) => { await mkdir(dirname(target), { recursive: true }); await copyFile(source, target); };
  const stageDeclaredFiles = async (files, destination) => {
    for (const entry of files) {
      if (typeof entry === 'string') {
        if (entry.startsWith('!')) continue;
        if (entry.includes('*')) {
          assert.ok(['desktop/widget-isolation/*.mjs', 'desktop/local-models/*.mjs', 'desktop/local-models/*.json'].includes(entry), entry);
          const parent = dirname(entry);
          const extension = entry.slice(entry.lastIndexOf('*') + 1);
          for (const name of await readdir(join(studio, parent))) {
            if (name.endsWith(extension) && !name.includes('.test.')) await copy(join(studio, parent, name), join(destination, parent, name));
          }
        } else await copy(join(studio, entry), join(destination, entry));
      } else {
        for (const name of entry.filter) {
          assert.equal(name.includes('*'), false, 'the fixture must materialize actual declared source files');
          await copy(join(studio, entry.from, name), join(destination, entry.to, name));
        }
      }
    }
  };
  await stageDeclaredFiles(metadata.build.files, stage);
  const worker = 'desktop/local-models/hash-worker.mjs';
  assert.ok(metadata.build.asarUnpack.includes(worker));
  const archive = join(root, 'app.asar');
  const output = await asar.createPackageWithOptions(stage, archive, { unpack: `**/${worker}` });
  if (output && typeof output.on === 'function') await finished(output);
  const result = verifyDesktopEntryClosure(archive);
  for (const name of ['desktop/main.mjs', 'desktop/storage-installation.mjs', 'src/migrations/windows-registered-sources.mjs', 'src/windows-current-identity.mjs',
    'desktop/local-models/index.mjs', 'desktop/local-models/hash-worker.mjs', 'desktop/local-models/catalog.v1.json', 'desktop/local-models/runtime-manifest.v1.json']) {
    assert.ok(result.files.includes(name), `${name} must resolve inside the actual ASAR`);
    assert.ok(asar.extractFile(archive, name).length > 0);
  }
  assert.equal(asar.statFile(archive, worker).unpacked, true);
  const fixture = join(root, 'model-bytes');
  const bytes = Buffer.from('owned hash worker fixture');
  await writeFile(fixture, bytes);
  const hashing = createHashing({ workerUrl: unpackedAsarUrl(pathToFileURL(join(archive, worker))) });
  assert.deepEqual(await hashing.hashFile(fixture, { signal: AbortSignal.timeout(5000) }), {
    sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length,
  });

  const thin = JSON.parse(await readFile(join(studio, 'electron-builder.remote.json'), 'utf8'));
  const thinStage = join(root, 'remote-app');
  await stageDeclaredFiles(thin.files, thinStage);
  await writeFile(join(thinStage, 'package.json'), JSON.stringify({ ...metadata, ...thin.extraMetadata }));
  const thinArchive = join(root, 'remote.asar');
  const thinOutput = await asar.createPackage(thinStage, thinArchive);
  if (thinOutput && typeof thinOutput.on === 'function') await finished(thinOutput);
  assert.ok(verifyDesktopEntryClosure(thinArchive).files.includes('desktop/remote-main.mjs'));
  assert.ok(asar.listPackage(thinArchive).every(path => !/(?:^|[/\\])local-models(?:[/\\]|$)/.test(path)));

  await rm(join(stage, 'src/windows-current-identity.mjs'));
  const broken = join(root, 'missing-shared-sid.asar');
  const brokenOutput = await asar.createPackage(stage, broken);
  if (brokenOutput && typeof brokenOutput.on === 'function') await finished(brokenOutput);
  assert.throws(() => verifyDesktopEntryClosure(broken), /Desktop archive dependency missing:.*windows-current-identity/);
});
