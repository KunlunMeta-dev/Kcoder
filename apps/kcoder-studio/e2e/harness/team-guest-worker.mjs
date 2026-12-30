import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { teamLinuxGuest } from './team-linux-guest.mjs';
import { normalizeServer, storedServer } from '../../src/server-config.js';
import { workspaceCwdObservationTargetIdentity } from '../../src/workspace-cwd-observation.js';

const sha = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export async function teamGuestTarget(context, binary) {
  const guest = await teamLinuxGuest(context, binary);
  const { work, remote } = guest;
  const controller = context.pathInState('guest-owner');
  await mkdir(controller, { mode: 0o700 });
  await mkdir(work, { mode: 0o700 });
  const git = async (...args) =>
    (
      await promisify(execFile)(
        '/usr/bin/git',
        [
          '-c',
          'user.name=Local fixture',
          '-c',
          'user.email=local@example.invalid',
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'commit.gpgsign=false',
          ...args,
        ],
        {
          timeout: 10000,
          cwd: work,
          env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
        }
      )
    ).stdout.trim();
  await git('init', '-q', '-b', 'main', '--template=');
  await writeFile(join(work, 'only-here'), 'never transfer this private source', { flag: 'wx' });
  await git('add', 'only-here');
  await git('commit', '-qm', 'local baseline');
  const original = await git('rev-parse', 'HEAD');
  const image = createHash('sha256');
  for await (const chunk of createReadStream(binary)) image.update(chunk);
  const expectedNativeSha256 = image.digest('hex');
  const first = await guest.boot();
  // An identical absolute path resolves in a different OS and repository.
  const [base, commit, tree] = (
    await remote(`set -eu
    cd '${work}'
    test ! -e only-here
    git init -q -b main --template=
    git config user.name Guest
    git config user.email guest@example.invalid
    echo base > only-there
    git add only-there
    git commit -qm base
    git rev-parse HEAD
    echo 'approved local output' > only-there
    git commit -qam report
    git rev-parse HEAD
    git rev-parse 'HEAD^{tree}'`)
  ).split('\n');
  for (const id of [base, commit, tree]) assert.match(id, /^[a-f0-9]{40}$/);
  assert.notEqual(commit, original);
  await assert.rejects(readFile(join(work, 'only-there')), { code: 'ENOENT' });
  const beforePin = performance.now();
  const pin = await remote('/usr/bin/sha256sum /usr/bin/kcoder', 120000);
  assert.equal(pin.split(' ')[0], expectedNativeSha256);
  const pinMs = Math.round(performance.now() - beforePin);
  await context.writeArtifactJson('guest-image.json', {
    independentKernel: true,
    differentRepositories: true,
    pinMs,
  });
  const target = {
    id: 'guest',
    label: 'isolated-linux',
    runtime: 'kcoder',
    transport: 'ssh',
    host: guest.host,
    port: guest.port,
    user: guest.user,
    command: '/usr/bin/kcoder',
    remoteCwd: work,
    remotePlatform: 'linux',
  };
  const grant = {
    version: 1,
    workerId: 'peer',
    epoch: 1,
    expiresAt: Math.floor(Date.now() / 1000) + 12 * 3600,
    workspace: work,
    repositoryId: 'fixture',
    baseCommit: base,
    commit,
    tree,
    parents: [base],
  };
  const artifact = sha([grant.repositoryId, base, commit, tree, [base]]);
  const reference = {
    targetId: target.id,
    targetPlatform: 'linux',
    targetRevision: workspaceCwdObservationTargetIdentity(JSON.stringify(target)),
    expectedNativeSha256,
    workerId: 'peer',
    epoch: 1,
    artifact,
  };
  const grantFile = '/home/pilot/profile/team-worker-grant-v1.json';
  const journal = '/home/pilot/profile/team-worker-state-v1.json';
  const authorize = async (enabled) =>
    remote(
      `umask 077; printf '%s' '${JSON.stringify({ ...grant, expiresAt: enabled ? grant.expiresAt : 1 })}' > ${grantFile}.next && mv ${grantFile}.next ${grantFile}`
    );
  await authorize(true);
  const entry = { ...target, workspace: work };
  delete entry.remoteCwd;
  const normalized = normalizeServer(entry, {
    repoRoot: context.runRoot,
    appServerBin: binary,
    workspace: work,
  });
  const bound = {
    ...reference,
    targetRevision: workspaceCwdObservationTargetIdentity(JSON.stringify(storedServer(normalized))),
  };
  return {
    guest,
    controller,
    work,
    remote,
    git,
    original,
    first,
    commit,
    pinMs,
    target,
    reference,
    artifact,
    authorize,
    journal,
    entry,
    gatewayEnv: { ...guest.gatewayEnv, KCODER_TEAM_WORKER_PEER: JSON.stringify(bound) },
    readJournal: async () => JSON.parse(await remote('cat ' + journal)),
  };
}
