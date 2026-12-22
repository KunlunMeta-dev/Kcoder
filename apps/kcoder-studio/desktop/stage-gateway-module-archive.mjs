import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { gatewayModuleArchiveLimit, gatewayModuleDigest, gatewayModulePath, readGatewayModuleArchive } from '../src/gateway-module-archive.mjs';

/** Derive the installed module paths from the ordinary desktop resource mapping. */
export async function stageGatewayModuleArchive({ studioRoot, destination }) {
  const { build } = JSON.parse(await readFile(join(studioRoot, 'package.json'), 'utf8'));
  const sources = new Map();
  const collect = async (from, to) => {
    const info = await lstat(from);
    if (info.isSymbolicLink()) throw new Error('Unsafe packaged Gateway module path');
    if (info.isDirectory()) {
      for (const name of (await readdir(from)).sort()) {
        if (!['__tests__', '__fixtures__'].includes(name) && !name.startsWith('.')) await collect(join(from, name), `${to}/${name}`);
      }
    } else if (info.isFile() && gatewayModulePath(to) && !/\.test[.-]/.test(to)) {
      if (sources.has(to)) throw new Error('Duplicate packaged Gateway module path');
      const bytes = await readFile(from);
      const source = bytes.toString('utf8');
      if (!Buffer.from(source).equals(bytes)) throw new Error('Invalid packaged Gateway module encoding');
      sources.set(to, source);
    }
  };
  for (const { from, to } of build.extraResources) {
    if (typeof to !== 'string' || !/^gateway\/(?:dev-server\.mjs$|src(?:\/|$)|shared\/)/.test(to)) continue;
    const source = resolve(studioRoot, from), sourcePath = relative(studioRoot, source);
    if (!sourcePath || sourcePath === '..' || sourcePath.startsWith(`..${sep}`)) throw new Error('Gateway packaging path escaped Studio');
    await collect(source, to.slice('gateway/'.length));
  }
  const archive = Buffer.from(JSON.stringify({ version: 1, modules: [...sources] }));
  if (!sources.has('dev-server.mjs') || archive.length > gatewayModuleArchiveLimit) throw new Error('Invalid Gateway module archive');
  await mkdir(dirname(destination), { recursive: true });
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, archive, { flag: 'wx' });
    await rename(temporary, destination);
  } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  return { schemaVersion: 1, sha256: gatewayModuleDigest(archive) };
}

/** A release must hold the same modules in the archive and ordinary Gateway layout. */
export async function verifyPackagedGatewayModuleArchive(gatewayRoot, pin) {
  if (pin?.schemaVersion !== 1) throw new Error('Invalid packaged Gateway module archive pin');
  const sources = await readGatewayModuleArchive(join(gatewayRoot, 'startup-modules.json'), pin.sha256);
  for (const [name, source] of sources) {
    const bytes = await readFile(join(gatewayRoot, name));
    if (!Buffer.from(source).equals(bytes)) throw new Error('Packaged Gateway module differs from its archive');
  }
}
