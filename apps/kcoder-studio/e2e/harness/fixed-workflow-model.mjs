import assert from 'node:assert/strict';
import { toolResult, toolSteps } from '../../integration/office/native-download-model.mjs';
import { nextWorkflowCall } from './workflow-model.mjs';

// Versions 1 and 2 share a conversation. Version 3 runs in a fresh recovery
// conversation. Each original run can cause one terminal notification follow-up.
const cold = ['ToolSearch', 'Workflow', 'receipt', 'notification'];
const stages = { ONE: 1, TWO: 2, THREE: 3 };
const steps = { 1: cold, 2: cold.slice(1), 3: cold };
const budget = Object.values(steps).reduce((limit, sequence) => limit + sequence.length, 0);

export function createFixedWorkflowModel() {
  const observedRuns = new Map();
  const trace = [];
  function respond({ body, requestNumber }, definitionId) {
    assert.ok(requestNumber <= budget, 'Bounded deterministic workflow protocol');
    const users = (body.messages ?? []).filter(message => message.role === 'user')
      .map(message => typeof message.content === 'string' ? message.content
        : message.content.filter(block => block.type === 'text').map(block => block.text).join('\n'));
    const marker = users.findLast(text => text.includes('FIXED_WORKFLOW_READONLY_'));
    const stage = stages[marker?.match(/FIXED_WORKFLOW_READONLY_(ONE|TWO|THREE)\b/)?.[1]];
    assert.ok(stage, 'Expected the original fixed workflow prompt');
    const record = action => {
      const index = trace.filter(item => item.stage === stage).length;
      assert.equal(action, steps[stage][index], `Unexpected fixed workflow request for version ${stage}`);
      trace.push({ requestNumber, stage, action });
    };
    const callId = `fixed-workflow-native-${stage}`;
    let result = toolResult(body, callId);
    if (result?.text) { try { result = JSON.parse(result.text); } catch { /* Require a structured receipt below. */ } }
    if (result) {
      assert.ok(typeof result.run_id === 'string' && result.run_id, 'Native Workflow must publish its real run ID');
      assert.equal(result.definition_id, definitionId);
      assert.equal(result.version, stage);
      if (observedRuns.has(stage)) {
        assert.equal(result.run_id, observedRuns.get(stage));
        const status = stage === 3 ? 'failed' : 'completed';
        assert.ok(users.some(text => text.includes(`<workflow_notification id="${result.run_id}"`) &&
          text.includes(`status="${status}"`)), 'Expected a terminal notification for this exact run');
        record('notification');
        return [{ delta: { content: `FIXED_WORKFLOW_${stage}_${status.toUpperCase()}` } }, { finishReason: 'stop' }];
      }
      record('receipt');
      observedRuns.set(stage, result.run_id);
      return [{ delta: { content: `FIXED_WORKFLOW_${stage}_ACCEPTED` } }, { finishReason: 'stop' }];
    }
    const call = nextWorkflowCall(body, { definition_id: definitionId, version: stage, args: {}, timeout_seconds: 180, max_agent_turns: 2 });
    record(call.name);
    return toolSteps(call.name === 'ToolSearch' ? `${callId}-lookup` : callId, call.name, call.input);
  }
  return { observedRuns, trace, respond };
}
