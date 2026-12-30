// The runner supplies a short-lived local allowance, never a provider secret.
// There is no alternate service or generated provider response in this entry.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { get } from 'node:https';
import { once } from 'node:events';
import { originalGuestWork } from './team-guest-work-client.mjs';
const agent = process.argv[2];
assert.ok(['codex', 'claude'].includes(agent));
assert.equal(process.getuid(), 1000);
const { model, provider, entries, anchor } = JSON.parse(await readFile('/home/pilot/allowance.json', 'utf8'));
const { marker, identity, hash, version } = entries[agent];
const endpoint = 'https://127.0.0.1:8123';
const [ok] = await once(
  get(endpoint + '/ready', {
    agent: false,
    ca: anchor,
    headers: { authorization: 'Bearer ' + identity },
    signal: AbortSignal.timeout(7000),
  }),
  'response'
);
ok.resume();
assert.equal(ok.statusCode, 204);
const summary = { agent, stage: 'configure' };
const objective = (name) =>
  name === 'root' ? 'Verify synthetic release notes' : 'Summarize synthetic release ' + marker;
const instruction = (name) =>
  '请使用 CreateGoal 创建一个目标，objective 必须是 ' +
  objective(name) +
  '。只调用这一个工具，不附加其他字段。目标创建成功后只回复已创建，不继续执行。';
await originalGuestWork({
  agent,
  program: '/opt/' + agent,
  hash,
  version,
  model,
  provider,
  access: identity,
  endpoint: endpoint + '/v1',
  summary,
  marker,
  objective,
  instruction,
  match: (text) => text.includes(marker),
  cancelRequested: () => false,
});
console.log(JSON.stringify(summary));
