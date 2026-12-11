import { writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { requireExecutable, waitFor } from './run-context.mjs';

export async function ownedOpenSsl(context, directory) {
  const fallback = process.platform === 'win32'
    ? join(process.env.ProgramFiles || 'C:\\Program Files', 'OpenSSL', 'bin', 'openssl.exe')
    : '/usr/bin/openssl';
  const binary = process.env.KCODER_E2E_OPENSSL_BIN || fallback;
  if (!isAbsolute(binary)) throw new Error('A fixture OpenSSL override must be an absolute path');
  await requireExecutable(binary, 'OpenSSL for the owned TLS fixture');
  await writeFile(join(directory, 'openssl.cnf'), '[req]\ndistinguished_name=owned_subject\n[owned_subject]\n', { flag: 'wx', mode: 0o600 });
  const env = context.isolatedEnvironment({ OPENSSL_CONF: 'openssl.cnf' });
  return async (label, args) => {
    const child = context.spawnOwned(label, binary, args, { cwd: directory, env });
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, 15000, label, 30, context.abortSignal);
    if (child.exitCode !== 0) throw new Error(`${label} failed to generate the owned TLS fixture`);
  };
}
