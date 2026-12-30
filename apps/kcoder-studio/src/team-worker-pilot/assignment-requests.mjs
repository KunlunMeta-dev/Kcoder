import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validAssignmentRequest, validAssignmentView } from '../../shared/teamAssignment.mjs';
import { requireCapturedNativeRemoteSourceClient } from '../remotes/source-client-owner.mjs';
import { assignmentPolicy, canAssign, digest } from './assignment-policy.mjs';
import { createAssignmentPool } from './assignment-pool.mjs';
import { assignmentProject } from './assignment-archive.mjs';
import { withAssignment } from './assignment-transport.mjs';
import { check, hash } from './storage.mjs';

const tickets = new WeakMap();
const starters = new WeakSet();
const observations = new WeakSet();
const admission = new Set(['queue', 'approve', 'run']);
// Only stable source coordinates name a durable operation. The full live
// target signature remains a connection fence in the captured source owner.
export function assignmentIdentity(binding, p) {
  const { account, project } = assignmentProject(binding, p);
  const id = hash(['assignment-v1', project, p.graphId, p.graphRevision, p.nodeId, p.task]);
  return { account, project, id };
}

function verifiedMember(member) {
  if (member?.state !== 'completed' || !member.threadId || !member.turnId) return false;
  const v = member.verification;
  return (
    v == null ||
    (v.status === 'verified' &&
      !!(v.file || v.command) &&
      (v.file == null || digest(v.digest)) &&
      (v.command == null || v.exitCode === 0))
  );
}

export function assignmentReady(graph, node, run) {
  if (
    !node ||
    !run ||
    run.graphId !== graph.graphId ||
    run.graphRevision !== graph.graphRevision ||
    graph.stopRequested ||
    !['draft', 'running', 'waiting_review', 'completed'].includes(graph.state)
  )
    return false;
  const members = new Map(run.members.map((m) => [m.nodeId, m]));
  if (
    members.size !== run.members.length ||
    members.size !== graph.nodes.length ||
    graph.nodes.some((n) => !members.has(n.nodeId))
  )
    return false;
  if (run.runId == null) {
    // Without a workspace run the only possible dependency evidence is the
    // latest verified report. Never use an earlier report to override a run.
    return (
      run.state === 'ready' &&
      !run.scheduled &&
      run.members.every((m) => !m.threadId && !m.turnId && !m.verification) &&
      node.dependsOn.every(
        (dep) =>
          graph.attempts.filter((a) => a.nodeId === dep).sort((a, b) => b.generation - a.generation)[0]
            ?.state === 'verified',
      )
    );
  }
  if (!((run.state === 'running' && run.scheduled) || (run.state === 'completed' && !run.scheduled)))
    return false;
  const selected = members.get(node.nodeId);
  const currentMember =
    run.state === 'running' &&
    (selected?.state === 'ready' ||
      (selected?.state === 'running' && selected.threadId && selected.turnId));
  if (!currentMember && !verifiedMember(selected)) return false;
  return node.dependsOn.every((dep) => verifiedMember(members.get(dep)));
}

async function readProject(broker, client, p, guard) {
  const { threadId, workId, graphId } = p;
  const read = async (method, params) => {
    const message = await new Promise((resolve) =>
      broker.sendInternalRequest(method, params, { onResponse: resolve }),
    );
    await guard();
    return broker.continuousWork.projectResponse(
      message,
      { method, params, client },
      broker.threadOwners,
      broker.ephemeralThreadOwners,
    ).result;
  };
  const page = await read('team/project/listArchived', { threadId, workId });
  check(page, 'PILOT_GRAPH');
  const { graph } = (await read('team/read', { threadId, workId, graphId })) ?? {};
  check(graph && graph.graphRevision >= p.graphRevision, 'PILOT_GRAPH');
  const node = graph.nodes.find((n) => n.nodeId === p.nodeId);
  const restricted = page.restrictedWorkIds.includes(workId);
  const run = await read('team/run/read', { threadId, workId, graphId });
  const archived = page.archivedWorkIds.includes(workId);
  const authorized =
    graph.graphRevision === p.graphRevision &&
    !archived &&
    !restricted &&
    assignmentReady(graph, node, run);
  return { authorized, archived, restricted, node };
}

function present(pool, p, ref, id, authorized, connection, peer, summary) {
  const { row, state, stats, reason } = pool.decision(ref, authorized);
  const actions = pool.actions(ref, authorized, peer);
  const { graphId, graphRevision, requestId, nodeId, task } = p;
  const { available, queued, slots, idle, failed, held } = stats;
  const view = {
    graphId,
    graphRevision,
    requestId,
    nodeId,
    task,
    assignmentId: id,
    targetId: ref.targetId,
    workerId: ref.workerId,
    account: ref.account,
    workspace: ref.workspace,
    artifact: ref.artifact,
    connection,
    state,
    reason:
      reason === 'ready' && connection === 'draining'
        ? 'draining'
        : reason === 'ready' && connection !== 'ready'
          ? 'unavailable'
          : reason === 'ready' && !peer?.available
            ? 'occupied'
            : reason,
    leaseUntil: row?.lease ?? null,
    available,
    queued,
    slots,
    idle,
    failed,
    held,
    starts: row ? row.starts : 0,
    actual: row?.actual ?? null,
    receipt: row?.receipt ?? null,
    costMicros: row?.actual != null && row.price != null ? row.actual * row.price : null,
    summary,
    actions,
    ticket: actions.length ? randomBytes(32).toString('hex') : null,
  };
  check(validAssignmentView(p, view), 'PILOT_RECEIPT');
  return { view, rev: row?.rev ?? 0 };
}

export async function handleAssignment(broker, client, message) {
  const { id, params: p } = message;
  const caps = broker.initializeResponse?.result?.capabilities?.experimental;
  const send = (payload) => {
    if (broker.clients.has(client))
      client.send({ jsonrpc: '2.0', id, collectionScope: 'team', ...payload });
  };
  const reject = (code, message) => send({ error: { code, message } });
  if (!canAssign(broker, client, caps)) return reject(-32601, 'Assignment unavailable');
  if (
    message.jsonrpc !== '2.0' ||
    !validAssignmentRequest(p) ||
    !(Number.isSafeInteger(id) || (typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)))
  )
    return reject(-32602, 'Invalid assignment');
  const { action, workId, threadId, task } = p;
  const pending = admission.has(action) ? starters : observations;
  if (pending.has(client)) return reject(-32032, 'Assignment busy');
  pending.add(client);
  const preview = tickets.get(client);
  tickets.delete(client);
  let pool,
    attempted = false;
  try {
    const owner = requireCapturedNativeRemoteSourceClient(client.nativeRemoteSourceOwner);
    const root = process.env.KCODER_CONFIG_DIR;
    const policy = assignmentPolicy(owner, workId);
    const guard = async () => {
      await owner.checkCurrentAuthority();
      check(
        client.nativeRemoteSourceOwner === owner &&
          broker.clients.has(client) &&
          broker.threadOwners.get(threadId) === client &&
          !broker.ephemeralThreadOwners.has(threadId) &&
          canAssign(broker, client, caps, policy, workId) &&
          root === process.env.KCODER_CONFIG_DIR,
        'PILOT_OWNER',
      );
    };
    await guard();
    const project = await readProject(broker, client, p, guard);
    const {
      account,
      project: source,
      id: assignmentId,
    } = assignmentIdentity(owner.localPilotBinding(), p);
    pool = createAssignmentPool({
      root,
      account,
      project: source,
      graphId: p.graphId,
      id: assignmentId,
      task,
      priority: project.node?.priority,
      policy,
    });
    if (project.archived) check(pool.read() && !admission.has(action), 'PILOT_DISABLED');
    const selected = pool.placement(action === 'queue' ? preview?.skipped : undefined);
    if (action !== 'inspect') {
      check(
        preview &&
          preview.owner === owner &&
          preview.expires > performance.now() &&
          preview.view.ticket === p.ticket &&
          preview.view.assignmentId === assignmentId &&
          preview.view.actions.includes(action) &&
          isDeepStrictEqual(preview.policy, policy) &&
          isDeepStrictEqual(preview.worker, selected),
        'PILOT_STALE',
      );
    }
    const inspect = async (worker) =>
      owner.withAuthorizedTarget(worker, async ({ target, verify }) => {
        check(
          target.user &&
            target.remoteCwd &&
            !target.security &&
            !target.settingsFile &&
            !target.profile,
          'PILOT_OWNER',
        );
        const ref = { ...worker, workspace: target.remoteCwd, account: target.user };
        const current = async (phase) => {
          await guard();
          if (['claim', 'execute', 'fetch'].includes(phase)) {
            const currentProject = await readProject(broker, client, p, guard);
            if (phase === 'fetch')
              check(
                !currentProject.archived &&
                  !currentProject.restricted &&
                  policy.roles.includes('results'),
                'PILOT_REVOKED',
              );
            else
              check(
                currentProject.authorized &&
                  pool.read()?.state === (phase === 'claim' ? 'reserved' : 'permitted'),
                'PILOT_STOPPED',
              );
          }
          verify();
        };
        await current();
        // During startup a fresh local stop confirmation must not wait for a
        // second SSH handshake. Only an owned, mutable row can offer stop here.
        if (action === 'inspect' && starters.has(client) && pool.read()) {
          return { worker, ...present(pool, p, ref, assignmentId, false, 'offline', null, null) };
        }
        if (action === 'stop') {
          attempted = true;
          pool.change(action, ref, false, null, preview.rev);
        }
        let observed,
          summary = null,
          connection = 'offline';
        try {
          await withAssignment(owner, ref, current, async (peer, ask) => {
            const original = pool.read();
            check(
              (!original || original.witness === peer.witness) &&
                (action === 'inspect' || action === 'stop' || preview.witness === peer.witness),
              'PILOT_REGISTRATION',
            );
            if (action !== 'inspect' && action !== 'stop') {
              await current();
              const commit = async () => {
                const allowed = admission.has(action)
                  ? (await readProject(broker, client, p, guard)).authorized
                  : false;
                verify();
                check(
                  preview.expires > performance.now() && (!admission.has(action) || allowed),
                  'PILOT_STALE',
                );
                attempted = true;
                pool.change(action, ref, allowed, peer, preview.rev, preview.skipped);
              };
              if (admission.has(action)) await pool.admit(commit);
              else await commit();
            }
            if (['run', 'stop', 'reconcile'].includes(action) && pool.read().state !== 'withdrawn')
              await pool.advance(action, peer, ask);
            if (!project.archived && !project.restricted)
              summary = await pool.fetch(peer, ask, () => current('fetch'));
            observed = peer;
            connection = peer.status;
          });
        } catch (error) {
          await current();
          if (!['inspect', 'stop'].includes(action) && !attempted) throw error;
          observed = undefined;
          summary = null;
          connection =
            error.message === 'PILOT_REVOKED'
              ? 'revoked'
              : ['PILOT_STALE', 'PILOT_RECEIPT', 'PILOT_REGISTRATION'].includes(error.message)
                ? 'changed'
                : 'offline';
        }
        if (summary) {
          const latest = await readProject(broker, client, p, guard);
          if (latest.archived || latest.restricted) summary = null;
        }
        await current();
        return {
          ...present(pool, p, ref, assignmentId, project.authorized, connection, observed, summary),
          worker,
          witness: observed?.witness,
          expiresAt: observed?.expiresAt,
        };
      });
    const reply =
      action === 'inspect' && project.authorized && policy.roles.includes('execute')
        ? await pool.preview(inspect)
        : await inspect(selected);
    await guard();
    if (reply.view.summary && !(reply.expiresAt > Math.floor(Date.now() / 1000))) {
      reply.view.summary = null;
      reply.view.connection = 'revoked';
    }
    if (reply.view.ticket)
      tickets.set(client, { ...reply, owner, policy, expires: performance.now() + 45000 });
    send({ result: { assignment: reply.view } });
  } catch {
    reject(
      attempted ? -32034 : -32602,
      attempted ? 'Inspect the original assignment' : 'Assignment unavailable',
    );
  } finally {
    pool?.close();
    pending.delete(client);
  }
}
