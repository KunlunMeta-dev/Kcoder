// Provision a separate, short-lived, loopback-only receiver for the worker tests.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, writeFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startSshFixture } from './ssh-fixture.mjs';
import { materializeWorkspace } from './workspace-fixture.mjs';
import { workspaceCwdObservationTargetIdentity } from '../../src/workspace-cwd-observation.js';
import { normalizeServer, storedServer } from '../../src/server-config.js';
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export async function teamSshTarget(context, binary) {
  const image = createHash('sha256');
  for await (const chunk of createReadStream(binary)) image.update(chunk);
  const peerRoot = context.pathInState('target-profile'),
    controllerRoot = context.pathInState('coordinator-profile');
  for (const dir of [peerRoot, controllerRoot]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
  }
  const { path: work } = await materializeWorkspace(context, 'git-history', { instanceId: 'worker-test' });
  const git = async (...args) =>
    (
      await promisify(execFile)(
        '/usr/bin/git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'user.name=Worker test',
          '-c',
          'user.email=test@example.invalid',
          ...args,
        ],
        {
          timeout: 8000,
          cwd: work,
          env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
        }
      )
    ).stdout.trim();
  const base = await git('rev-parse', 'HEAD');
  await writeFile(join(work, 'review.txt'), 'approved output', { flag: 'wx' });
  await git('add', '--', 'review.txt');
  await git('commit', '-qm', 'approved local artifact');
  const tree = await git('rev-parse', 'HEAD^{tree}'),
    commit = await git('rev-parse', 'HEAD');
  const grant = {
    version: 1,
    workerId: 'peer',
    epoch: 1,
    expiresAt: Math.floor(Date.now() / 1000) + 900,
    workspace: work,
    repositoryId: 'fixture',
    baseCommit: base,
    commit,
    tree,
    parents: [base],
  };
  const grantFile = join(peerRoot, 'team-worker-grant-v1.json');
  await writeFile(grantFile, JSON.stringify(grant), { mode: 0o600, flag: 'wx' });
  const ssh = await startSshFixture(context, { configDirectory: peerRoot, strictKnownHost: true });
  assert.equal(ssh.listenHost, '127.0.0.1');
  const target = {
    id: 'peer',
    label: '受控校验主机',
    runtime: 'kcoder',
    transport: 'ssh',
    host: ssh.listenHost,
    user: ssh.user,
    port: ssh.port,
    command: binary,
    remoteCwd: work,
    remotePlatform: 'linux',
  };
  const artifact = hash([grant.repositoryId, base, commit, tree, [base]]);
  const reference = {
    targetId: target.id,
    targetRevision: workspaceCwdObservationTargetIdentity(JSON.stringify(target)),
    targetPlatform: 'linux',
    expectedNativeSha256: image.digest('hex'),
    workerId: grant.workerId,
    artifact,
    epoch: 1,
  };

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
    work,
    git,
    peerRoot,
    controllerRoot,
    grant,
    grantFile,
    ssh,
    target,
    reference,
    artifact,
    entry,
    gatewayEnv: { ...ssh.gatewayEnv, KCODER_TEAM_WORKER_PEER: JSON.stringify(bound) },
  };
}
