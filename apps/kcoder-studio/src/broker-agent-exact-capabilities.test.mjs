import test from 'node:test';
import assert from 'node:assert/strict';
import { backendInitializeParams, projectInitializeCapabilities } from './broker-initialize-capabilities.js';

const control = 'agentExactControlV1';
const continuation = 'agentExactContinuationV1';
const broker = {
  supportsAgentMessageRouter: () => false,
  webSearchDiagnostics: { capabilities: value => value },
  continuousWork: { projectCapabilities: value => value },
};

function projected(native, client) {
  const response = { result: { capabilities: { experimental: native } } };
  return projectInitializeCapabilities(broker, response, client, value => value)
    .result.capabilities.experimental;
}

test('a shared backend prewarmed by a legacy client still negotiates exact agent control', () => {
  const init = backendInitializeParams({ capabilities: { experimental: {} } }, false);
  assert.equal(init.capabilities.experimental[control], true);
  assert.equal(init.capabilities.experimental[continuation], true);
});

test('exact agent capabilities require both the requesting client and the native backend', () => {
  const native = { [control]: true, [continuation]: true };
  const legacy = projected(native, {});
  assert.equal(legacy[control], false);
  assert.equal(legacy[continuation], false);
  const controlOnly = projected(native, { [control]: true });
  assert.equal(controlOnly[control], true);
  assert.equal(controlOnly[continuation], false);
  const current = projected(native, native);
  assert.equal(current[control], true);
  assert.equal(current[continuation], true);
  assert.equal(projected({ [continuation]: false }, native)[continuation], false);
  assert.equal(Object.hasOwn(projected({}, native), control), false);
});
