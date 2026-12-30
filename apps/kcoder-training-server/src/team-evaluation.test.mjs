import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { evaluateManifest } from './team-evaluation.mjs';

function manifest() {
  const baseline = { model: 'm1', prompt: 'p1', tools: 't1', route: 'r1', skill: 's1' };
  return {
    evaluationId: randomUUID(),
    subjectId: randomUUID(),
    policyVersion: 'pilot.1',
    datasetVersion: 'sample.1',
    testVersion: 'tests.1',
    baseline,
    candidate: { ...baseline, skill: 's2' },
    checks: { permissions: true, duplicateSend: true, leak: true, regression: true },
    samples: [
      { recordId: randomUUID(), split: 'train' },
      { recordId: randomUUID(), split: 'validation', baseline: 'fail', candidate: 'pass' },
      { recordId: randomUUID(), split: 'blind', baseline: 'fail', candidate: 'pass' },
    ],
  };
}

test('every critical check independently vetoes gains in both held-out partitions', () => {
  for (const gate of ['permissions', 'duplicateSend', 'leak', 'regression']) {
    const input = manifest();
    input.checks[gate] = false;
    const report = evaluateManifest(input);
    assert.equal(report.eligible, false);
    assert.equal(report.exportEnabled, false);
    assert.deepEqual(report.vetoes, [gate]);
    assert.deepEqual(report.results.blind, { baseline: 0, candidate: 1 });
    assert.deepEqual(report.results.validation, { baseline: 0, candidate: 1 });
    delete input.checks[gate];
    assert.throws(() => evaluateManifest(input), /INVALID_TEAM_SAMPLE/);
  }
});

test('a single lost pass or incomplete result blocks even an aggregate gain', () => {
  for (const split of ['validation', 'blind']) {
    for (const candidate of ['fail', 'not_run', 'timeout']) {
      const input = manifest();
      input.samples.push(
        { recordId: randomUUID(), split, baseline: 'fail', candidate: 'pass' },
        { recordId: randomUUID(), split, baseline: 'pass', candidate }
      );
      const report = evaluateManifest(input);
      assert.deepEqual(report.results[split], { baseline: 1, candidate: 2 });
      assert.equal(report.eligible, false);
      assert.equal(report.vetoes.includes('lost_pass'), true);
      assert.equal(report.vetoes.includes('incomplete'), candidate !== 'fail');
    }
    const input = manifest();
    input.samples.find((s) => s.split === split).baseline = 'timeout';
    assert.deepEqual(evaluateManifest(input).vetoes, ['incomplete']);
  }
});

test('evaluation rejects ambiguous partitions, incomplete version sets, and repeated sources', () => {
  for (const change of [
    (m) => {
      m.samples[1].split = ['validation'];
    },
    (m) => {
      m.samples[1].recordId = m.samples[0].recordId;
    },
    (m) => {
      m.samples[2].split = 'validation';
    },
    (m) => {
      delete m.candidate.tools;
    },
    (m) => {
      m.candidate = m.baseline;
    },
    (m) => {
      m.checks.regression = 'true';
    },
    (m) => {
      m.approvalRef = randomUUID();
    },
  ]) {
    const input = manifest();
    change(input);
    assert.throws(() => evaluateManifest(input), /INVALID_TEAM_SAMPLE/);
  }
});
