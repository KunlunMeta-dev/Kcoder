import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

if (process.platform !== 'linux') throw new Error('The Linux packaging suite requires a Linux host');
const studio = createRequire(new URL('../../apps/kcoder-studio/package.json', import.meta.url));
const electron = createRequire(studio.resolve('electron/package.json'));
const { version } = electron('./package.json');
const checksums = electron('./checksums.json');
const filename = `electron-v${version}-linux-${process.arch}.zip`;
const expected = checksums[filename];
if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('The locked Electron dependency has no digest for this archive');

let source = process.env.KCODER_E2E_ELECTRON_ARCHIVE;
if (source && !isAbsolute(source)) throw new Error('The test Electron archive must be an absolute path');
if (!source) {
  const { downloadArtifact } = await import(pathToFileURL(electron.resolve('@electron/get')).href);
  source = await downloadArtifact({ version, platform: 'linux', arch: process.arch, artifactName: 'electron', checksums });
}

const owned = await mkdtemp(join(tmpdir(), 'kcoder-linux-package-electron-'));
try {
  // Verify the exact owned copy the packager will unpack. The npm package already
  // supplies the release digests, including for cached or explicitly provided ZIPs.
  const archive = join(owned, filename);
  await copyFile(source, archive);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  if (hash.digest('hex') !== expected) throw new Error('The Electron archive differs from the pinned release');
  await chmod(archive, 0o400);
  const child = spawn('pnpm', ['run', 'desktop:pack:dir', `--config.electronDist=${archive}`], { stdio: 'inherit' });
  const stop = () => child.kill('SIGTERM');
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const [code, signal] = await once(child, 'close');
    if (signal) throw new Error(`Linux desktop packaging ended with ${signal}`);
    process.exitCode = code ?? 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
} finally {
  await rm(owned, { recursive: true, force: true });
}
