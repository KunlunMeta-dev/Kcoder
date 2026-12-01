import { spawn } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const stdinEnvironmentKey = 'KCODER_E2E_OWNED_STDIN_V1';
const bridge = fileURLToPath(import.meta.url);

/** The Windows supervisor's stdin is a control channel, never target input. */
export function ownedStdinInvocation(context, spec, input, platform = process.platform) {
  if (platform !== 'win32' || input === undefined) return { ...spec, input };
  if (!isAbsolute(spec.command)) throw new Error('Owned input target must be absolute');
  const bytes = Buffer.from(input);
  if (bytes.length > 512 * 1024) throw new Error('Owned input exceeds its transport bound');
  const encoded = bytes.toString('base64');
  context.registerSecret(encoded);
  return { command: process.execPath, args: [bridge, spec.command, ...spec.args],
    options: { ...spec.options, env: context.isolatedEnvironment({ ...spec.options?.env, [stdinEnvironmentKey]: encoded }) },
    input: undefined };
}

if (process.argv[1] && resolve(process.argv[1]) === bridge) {
  const encoded = process.env[stdinEnvironmentKey];
  delete process.env[stdinEnvironmentKey];
  const [command, ...args] = process.argv.slice(2);
  if (!command || !isAbsolute(command) || typeof encoded !== 'string'
      || encoded.length > 700000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new Error('Invalid owned input bridge request');
  }
  const input = Buffer.from(encoded, 'base64');
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  let failed = false;
  child.once('error', () => { failed = true; process.exitCode = 1; });
  child.stdin.on('error', () => { failed = true; });
  child.once('close', code => { input.fill(0); process.exitCode = failed || code === null ? 1 : code; });
  child.stdin.end(input);
}
