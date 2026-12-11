import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { waitFor } from './run-context.mjs';

const execute = promisify(execFile);

export async function removeOwnedTrainingPostgres(name, owner, run = execute) {
  assert.match(name, /^kcoder-training-pg-[a-f0-9-]{36}$/);
  assert.match(owner, /^[a-f0-9-]{36}$/);
  let inspected;
  try { inspected = await run('docker', ['inspect', '--format', '{{index .Config.Labels "kcoder.test.owner"}}', name], { timeout: 10000 }); }
  catch (error) {
    if (/No such (?:object|container)/i.test(error.stderr ?? '')) return;
    throw error;
  }
  assert.equal(inspected.stdout.trim(), owner, 'Only the original fixture container may be removed');
  await run('docker', ['rm', '--force', '--volumes', name], { timeout: 15000 });
}

export async function startTrainingPostgres(context) {
  const owner = randomUUID(), name = `kcoder-training-pg-${owner}`;
  const password = randomBytes(32).toString('hex');
  context.registerSecret(password);
  context.metadata.trainingPostgres = { owner, name, image: 'postgres:15.7-alpine' };
  const image = (await execute('docker', ['image', 'inspect', '--format', '{{.Id}}', 'postgres:15.7-alpine'], { timeout: 10000 })).stdout.trim();
  assert.match(image, /^sha256:[a-f0-9]{64}$/);
  const scratch = await context.createOwnedScratchDirectory('training-pg', { baseDirectory: '/tmp', requiredBytes: 4096 });
  const socketDirectory = context.pathInScratch(scratch, 'socket');
  await mkdir(socketDirectory, { mode: 0o700 });
  context.addCleanup('remove exact owned PostgreSQL fixture and its volume', () => removeOwnedTrainingPostgres(name, owner));
  const child = context.spawnOwned('training-postgres', 'docker', [
    'run', '--rm', '--name', name, '--label', `kcoder.test.owner=${owner}`,
    '--network', 'none', '--mount', `type=bind,source=${socketDirectory},target=/var/run/postgresql`,
    '--env', 'POSTGRES_PASSWORD', '--env', 'POSTGRES_DB=kcoder_training_fixture', image,
  ], { env: context.isolatedEnvironment({ POSTGRES_PASSWORD: password }) });
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error('Owned PostgreSQL container exited before readiness');
    try { return (await stat(join(socketDirectory, '.s.PGSQL.5432'))).isSocket(); }
    catch { return false; }
  }, 15000, 'owned PostgreSQL socket', 100, context.abortSignal);
  const connectionString = `postgresql://postgres:${password}@localhost/kcoder_training_fixture?host=${encodeURIComponent(socketDirectory)}`;
  context.registerSecret(connectionString);
  await context.writeArtifactJson('postgres-fixture.json', { owner, name, image, transport: 'owned Unix socket; no container network', isolated: true });
  return { connectionString };
}
