import assert from 'node:assert/strict';
import { join } from 'node:path';
import { runIntegration, requireExecutable } from '../../e2e/harness/run-context.mjs';
import { teamLinuxGuest } from '../../e2e/harness/team-linux-guest.mjs';
if (process.env.KCODER_TEST_TEAM_GUEST !== '1') throw Error('Explicit owned guest required');
await runIntegration(
  import.meta.url,
  {
    testId: 'team-executor-guest',
    tier: 'manual-live',
    retainSuccessEvidence: true,
    modelPolicy:
      'Isolated Linux guest, operator-supplied standalone programs, no personal login or network route, synthetic loopback provider only.',
  },
  async (context) => {
    const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN, 'KCoder');
    const scenario = process.env.KCODER_TEST_TEAM_GUEST_CASE ?? 'success';
    assert.ok(['success', 'rejected', 'tool', 'cut', 'cancel', 'unmetered'].includes(scenario));
    const codex = await requireExecutable(process.env.KCODER_TEST_CODEX_ELF, 'test Codex');
    const claude = await requireExecutable(process.env.KCODER_TEST_CLAUDE_ELF, 'test Claude');
    const bwrap = await requireExecutable(
      join(process.env.KCODER_E2E_GUEST_TOOLS, 'usr/bin/bwrap'),
      'guest bwrap'
    );
    const guest = await teamLinuxGuest(context, binary, { codex, claude, bwrap });
    await guest.boot();
    const report = {};
    for (const agent of ['codex', 'claude']) {
      const entry = await guest.probe(agent, scenario);
      await context.writeArtifactJson('probe-' + agent + '.json', entry);
      assert.equal(entry.agent, agent);
      assert.equal(entry.versionVerified, true);
      assert.equal(entry.cleaned, true);
      report[agent] = entry;
    }
    await guest.shutdown();
    for (const trial of Object.values(report)) {
      assert.equal(trial.emptyProfileLoginRefused, true);
      assert.ok(
        trial.missing.length === 0 ||
          (trial.agent === 'claude' &&
            trial.missing.length === 1 &&
            trial.missing[0] === '--max-turns' &&
            trial.turnFlagRecognized)
      );
      const success = ['success', 'unmetered'].includes(scenario);
      assert.equal(
        trial.native?.stage,
        success ? 'complete' : 'withheld',
        trial.agent + ' ' + trial.native?.stage
      );
      assert.equal(trial.native?.goals, 2);
      assert.equal(trial.native?.unexpected, 0);
      assert.equal(trial.native?.calls, 1);
      assert.equal(trial.native?.attempts, 1);
      assert.equal(trial.native?.executed, success);
      assert.equal(trial.native?.resultIssued, success);
      if (success) assert.equal(trial.native?.correct, true);
      if (scenario === 'success') {
        assert.deepEqual(trial.native.usage, { inputTokens: 101, outputTokens: 9 });
        assert.equal(trial.native.events, trial.success.frames.length);
        for (const mode of ['success', 'cancel', 'rejected']) {
          assert.equal(trial[mode].calls.length, 1);
          const request = trial[mode].calls[0];
          assert.ok(request.prompt && request.testHeader && request.model && request.stream);
          assert.equal(trial[mode].output, mode === 'success');
        }
      } else assert.equal(trial.native.usage, undefined);
      if (scenario === 'cancel') assert.equal(trial.native.cancelled, true);
      assert.equal(trial.native?.replayed, true);
      assert.equal(trial.native?.leaks, 0);
      assert.equal(trial.native?.toolDeclarations, 0);
      assert.equal(trial.native?.ownerExit, 0);
      assert.equal(trial.native?.pending, 0);
    }
    return report;
  }
);
