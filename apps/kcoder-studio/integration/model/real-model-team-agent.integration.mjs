import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { runIntegration, requireExecutable } from '../../e2e/harness/run-context.mjs';
import { realModelPreflight } from '../../e2e/harness/real-model.mjs';
import { teamLinuxGuest } from '../../e2e/harness/team-linux-guest.mjs';
import { guestProviderLink } from '../../e2e/harness/team-guest-provider.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';

if (process.env.KCODER_TEST_TEAM_GUEST !== '1' || process.env.KCODER_E2E_REAL_MODEL !== '1')
  throw Error('Explicit guest and real model authorizations required');

await runIntegration(
  import.meta.url,
  {
    testId: 'team-approved-model-linux-guest',
    tier: 'manual-live',
    modelPolicy: 'real-model-required',
    retainSuccessEvidence: true,
  },
  async (context) => {
    const { path: cwd } = await materializeWorkspace(context, 'minimal', {
      instanceId: 'team-guest-approval',
    });
    const model = await realModelPreflight(process.env.KCODER_E2E_MODEL_PROFILE, { cwd });
    const agent = process.env.KCODER_TEST_TEAM_PROGRAM;
    assert.ok(['codex', 'claude'].includes(agent));
    const program = await requireExecutable(
      process.env['KCODER_TEST_' + agent.toUpperCase() + '_ELF'],
      'pinned test client'
    );
    const version = process.env.KCODER_TEST_TEAM_PROGRAM_VERSION;
    assert.match(version, /^(?:codex-cli [0-9.]+|[0-9.]+ \(Claude Code\))$/);
    const image = createHash('sha256');
    for await (const chunk of createReadStream(program)) image.update(chunk);
    const hash = image.digest('hex');
    assert.equal(
      hash,
      process.env.KCODER_TEST_TEAM_PROGRAM_SHA256,
      'only an explicitly pinned program may use the live provider'
    );
    const bwrap = await requireExecutable(
      join(process.env.KCODER_E2E_GUEST_TOOLS, 'usr/bin/bwrap'),
      'guest isolation'
    );
    const live = await guestProviderLink(context, model, { [agent]: { version, hash } });
    const guest = await teamLinuxGuest(context, model.kcoderBin, { [agent]: program, bwrap }, live);
    await guest.boot();
    let result;
    try {
      live.activate(agent);
      result = await guest.probe(agent);
    } finally {
      live.disable();
      await context.writeArtifactJson('observations.json', {
        provider: model.provider,
        model: model.model,
        agent,
        version,
        requests: live.charges[agent],
        outcome: result ?? null,
      });
      await guest.shutdown();
    }
    const evidence = live.charges[agent];
    assert.equal(evidence.submitted, 5);
    assert.equal(evidence.completed, 5);
    assert.equal(evidence.refused, 0);
    assert.equal(result.stage, 'complete');
    assert.equal(result.approvedGoals, 2);
    assert.equal(result.correct, true);
    assert.equal(result.replayed, true);
    assert.equal(result.state, 'waiting_review');
    assert.equal(result.executed, true);
    assert.equal(result.attempts, 1);
    assert.equal(result.ownerExit, 0);
    assert.equal(result.pending, 0);
    return {
      agent,
      version,
      provider: model.provider,
      model: model.model,
      completedTurns: evidence.completed,
      attempts: 1,
      markerVerified: true,
      reportedUsage: result.usage ?? null,
      replayedWithoutSending: true,
    };
  }
);
