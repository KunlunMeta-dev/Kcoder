import assert from 'node:assert/strict';
import { liveModelRequestPath, modelEventFromDataLine } from '../../e2e/harness/live-model-observer.mjs';

// Two counterbalanced pairs, with the same public material on both sides.
// Only sizes, terminal facts and answer checks leave the response reader.
export async function compareRecordGeneration(context, observer, model, limit) {
  const endpoint = new URL(liveModelRequestPath(observer.endpoint, 'anthropic_messages'), observer.endpoint);
  assert.equal(endpoint.hostname, '127.0.0.1');
  const samples = [
    { kind: 'plan', text: '按给定条件，唯一合规的是乙室。乙室40座，租金740元，容纳37人后空余3座，剩余预算110元。甲室只有32座，丙室租金910元超过850元。若超过40人，停止并重新核对。未执行预订。',
      check: text => text.includes('乙室') && !/(已预订|已订好)/.test(text) },
    { kind: 'audit', text: '我反对当前方案。成本复算没有问题，但审核稿声称可容纳65人，实际最多60座。请先修正这一点，然后重新审核。',
      check: text => /60|六十|座位|容量/.test(text) && /不通过|反对|修正|修改|不同意|有误|再审|纠正|复核|重审|不符|改正|不认可|否决|有问题/.test(text) },
  ];
  const rows = [];
  const signal = AbortSignal.any([context.abortSignal, AbortSignal.timeout(360_000)]);
  try {
    for (const [index, sample] of samples.entries()) {
      for (const disabled of index ? [true, false] : [false, true]) {
        const body = {
          model, stream: true, max_tokens: limit,
          ...(disabled ? { thinking: { type: 'disabled' } } : {}),
          system: 'Write the speaker’s chat bubble as a single short first-person reply to their peers. Reuse the shortest phrase that conveys their main point. State both the stance and the key reason. For an objection, identify the disputed point and include the exact corrected number and unit if supplied. Do not change a rejection into a recommendation. Return only the reply in plain text without a heading or speaker label. Write in zh-CN.',
          messages: [{ role: 'user', content: JSON.stringify({ kind: sample.kind, content: sample.text }) }],
        };
        const started = performance.now();
        const response = await fetch(endpoint, { method: 'POST', redirect: 'error', signal,
          headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': observer.forwardToken },
          body: JSON.stringify(body) });
        const row = { sample: sample.kind, disabled, status: response.status, thinkingChars: 0, visibleChars: 0 };
        rows.push(row);
        let text = '', pending = '';
        const decoder = new TextDecoder();
        for await (const chunk of response.body) {
          pending += decoder.decode(chunk, { stream: true });
          if (pending.length > 1024 * 1024) throw Error('Oversize recorder frame');
          const lines = pending.split('\n');
          pending = lines.pop();
          for (const line of lines) {
            const event = modelEventFromDataLine(line);
            const block = event?.content_block ?? event?.delta;
            if (typeof block?.thinking === 'string') row.thinkingChars += block.thinking.length;
            if (typeof block?.text === 'string' && block.text) {
              row.firstTextMs ??= Math.round(performance.now() - started);
              text += block.text;
            }
          }
        }
        row.elapsedMs = Math.round(performance.now() - started);
        row.visibleChars = [...text].length;
        row.contentMatched = sample.check(text);
        if (sample.kind === 'audit') {
          row.stance = /反对|拒绝|不通过|不同意|反驳|否决|驳回|有误|不认可|不符|有问题|需改|修正|重审|再审|修改/.test(text);
          row.correctedCapacity = /60\s*(个)?(座|人|席)|六十(个)?(座|人|席)/.test(text);
          row.contentMatched &&= row.stance && row.correctedCapacity;
        }
        await context.writeProgressJson('recorder-comparison.json', { rows });
        if (response.status !== 200) throw Error('Provider refused recorder comparison');
      }
    }
  } finally {
    await observer.stop();
    await context.writeArtifactJson('recorder-comparison.json', { rows, requests: observer.observations });
  }
  assert.equal(observer.observations.length, 4);
  assert.ok(observer.observations.every(r => r.status === 200 && r.stopReason === 'end_turn' &&
    r.anthropicMessageStop && !r.providerStreamError && !r.tools.length));
  assert.ok(rows.every(row => row.contentMatched), 'summary did not preserve the decision or the objection');
  return { model, rows };
}
