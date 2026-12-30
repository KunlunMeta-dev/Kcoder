import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { notifyStage } from './windows-group-notify.mjs';

const plan = { testedCommit: 'a'.repeat(40), testedTree: 'b'.repeat(40) };
const config = { threadId: 'existing', node: process.execPath, appMcpServer: 'explicit-installed-server' };
test('a real terminal worker result continues the same chat once', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'kwt-notify-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, 'status.json'), JSON.stringify({ commit: plan.testedCommit, tree: plan.testedTree,
    state: 'failed', results: [{ id: '02-clippy', status: 'FAIL', seconds: 12 }] }));
  let calls = 0;
  const submit = async args => { ++calls; assert.equal(args.arguments.threadId, config.threadId);
    assert.match(args.arguments.prompt, /workerState=failed/); return { content: [] }; };
  await notifyStage(config, plan, directory, 'slow', submit);
  await notifyStage(config, plan, directory, 'slow', submit);
  assert.equal(calls, 1);
});
test('mismatched source and lost delivery outcomes are never blindly retried', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'kwt-notify-unknown-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, 'status.json'), JSON.stringify({ commit: 'c'.repeat(40), tree: plan.testedTree }));
  let calls = 0;
  const submit = async () => { ++calls; throw new Error('lost acknowledgement'); };
  await assert.rejects(notifyStage(config, plan, directory, 'slow', submit), /source mismatch/);
  assert.equal(calls, 0);
  await writeFile(path.join(directory, 'status.json'), JSON.stringify({ commit: plan.testedCommit, tree: plan.testedTree }));
  await assert.rejects(notifyStage(config, plan, directory, 'slow', submit), /lost acknowledgement/);
  await assert.rejects(notifyStage(config, plan, directory, 'slow', submit), /uncertain/);
  assert.equal(calls, 1);
  assert.equal(JSON.parse(await readFile(path.join(directory, 'continuation.json'), 'utf8')).status, 'DELIVERY_STARTED');
});

test('host preparation uses its authoritative build receipt and continues only once', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'kwt-host-notify-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, 'host-result.json'), JSON.stringify({ commit: plan.testedCommit,
    tree: plan.testedTree, status: 'PREPARED', results: [{ id: 'host-native-build', exitCode: 0, seconds: 42 }] }));
  let calls = 0;
  const submit = async args => { ++calls; assert.match(args.arguments.prompt, /workerState=PREPARED/);
    assert.match(args.arguments.prompt, /第一次执行必须是 startup suite/); return { content: [] }; };
  await notifyStage(config, plan, directory, 'host-prepare', submit);
  await notifyStage(config, plan, directory, 'host-prepare', submit);
  assert.equal(calls, 1);
});

test('missing host build evidence stays unknown and wrong source never submits a continuation', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'kwt-host-unknown-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let calls = 0;
  const submit = async args => { ++calls; assert.match(args.arguments.prompt, /workerState=UNKNOWN/);
    return { content: [] }; };
  await notifyStage(config, plan, directory, 'host-prepare', submit);
  const other = await mkdtemp(path.join(tmpdir(), 'kwt-host-mismatch-'));
  t.after(() => rm(other, { recursive: true, force: true }));
  await writeFile(path.join(other, 'host-result.json'), JSON.stringify({ commit: 'c'.repeat(40), tree: plan.testedTree, status: 'PREPARED' }));
  await assert.rejects(notifyStage(config, plan, other, 'host-prepare', submit), /source mismatch/);
  assert.equal(calls, 1);
});
