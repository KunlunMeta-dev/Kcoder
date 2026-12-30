// Only the existing run-owned loopback SSH fixture may receive this grant.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function prepareAssignment(context, peer, workspace) {
  assert.equal(peer.ssh.listenHost, '127.0.0.1');
  const ref = JSON.parse(peer.gatewayEnv.KCODER_TEAM_WORKER_PEER);
  const grant = {
    version: 2,
    workerId: 'documents',
    epoch: 1,
    expiresAt: Math.floor(Date.now() / 1000) + 1200,
    mode: 'ready',
    workspace: peer.work,
    tasks: ['text-metrics', 'json-audit'],
    inputs: [['review.txt', sha(await readFile(join(peer.work, 'review.txt')))]],
  };
  const write = async (path, data) => {
    await writeFile(path + '.tmp', JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    await rename(path + '.tmp', path);
  };
  const authorize = (mode) =>
    write(join(peer.peerRoot, 'team-worker-grant-v2.json'), { ...grant, mode });
  const config = (workId) =>
    write(context.pathInState('profile', 'team-assignment-pool-v1.json'), {
      version: 1,
      mode: 'open',
      principal: 'localOs',
      source: { targetId: 'local', workspace },
      projects: [workId],
      roles: ['read', 'execute', 'results'],
      approval: false,
      budget: 3,
      projectBudget: 2,
      workers: [
        {
          ...ref,
          workerId: grant.workerId,
          mode: 'open',
          uid: process.geteuid(),
          priceMicros: null,
          tasks: grant.tasks,
          artifact: sha(JSON.stringify([grant.tasks, grant.inputs])),
        },
      ],
    });
  await authorize('ready');
  await config('team-project-pending');
  return async ({ plan, page, board, counts, errors, pick }) => {
    assert.ok(plan.workId.startsWith('team-project-'));
    await config(plan.workId);
    const heading = board.locator('summary').filter({ hasText: /远端只读任务|Remote read-only tasks/ });
    await heading.click({ timeout: 10000 });
    const panel = heading.locator('..');
    const button = (name) => panel.getByRole('button', { name });
    const click = async (name) => button(name).click({ timeout: 18000 });
    const inspect = /^核对目标和回执$|^Check host and receipt$/;
    const confirm = /^确认$|^Confirm$/;
    assert.equal(counts['team/assignment'] ?? 0, 0);
    await pick(panel.locator('select').first(), plan.nodes[0].nodeId);
    await click(inspect);
    await click(/^加入队列$|^Join queue$/);
    await click(/^取消$|^Cancel$/);
    assert.equal(counts['team/assignment'], 1);
    await click(/^加入队列$|^Join queue$/);
    await click(confirm);
    await click(/^开始执行$|^Start task$/);
    await panel.getByText(/预留一个执行单位|Reserve one unit/).waitFor({ timeout: 5000 });
    await click(confirm);
    await panel.getByText(/15 字节、1 行、2 个|15 bytes, 1 lines, 2/).waitFor({ timeout: 18000 });
    assert.equal(counts['team/assignment'], 3);
    await page.setViewportSize({ width: 390, height: 844 });
    await panel.scrollIntoViewIfNeeded();
    assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await panel.screenshot({ path: context.pathInArtifacts('worker-summary-narrow.png') });
    await authorize('revoked');
    await click(inspect);
    await panel.getByText(/目标已撤权|Access revoked/).waitFor({ timeout: 18000 });
    assert.doesNotMatch(await panel.innerText(), /15 字节|15 bytes/);
    assert.equal(counts['turn/start'] ?? 0, 0);
    assert.equal(counts['team/assignment'], 4);
    assert.deepEqual(errors, []);
    return {
      loopbackSsh: true,
      physicalHosts: 1,
      modelTurns: 0,
      confirmedStarts: 1,
      withheldAfterRevocation: true,
    };
  };
}
