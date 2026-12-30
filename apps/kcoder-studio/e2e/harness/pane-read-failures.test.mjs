import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { observePaneReadFailures } from './pane-read-failures.mjs';

const origin = 'http://127.0.0.1:43210';
const inbox = '/api/channels/inbox?serverId=local&threadId=one&workspacePath=private';
async function fixture() {
  const frame = {};
  let record, failure;
  const window = {
    fetch: (_input, { signal }) => Promise.reject(signal.reason ?? new DOMException('failed', 'AbortError')),
  };
  const page = {
    mainFrame: () => frame,
    exposeBinding(name, callback) {
      record = callback;
      window[name] = (...args) => callback({ frame }, ...args);
    },
    addInitScript(fn, argument) {
      runInNewContext('(' + fn.toString() + ')(argument)', { argument, URL, window, location: { href: origin } });
    },
    on(name, listener) {
      assert.equal(name, 'requestfailed');
      failure = listener;
    },
  };
  const diagnostics = { requestFailures: [] };
  const settle = await observePaneReadFailures(page, origin, { stage: 'test', diagnostics });
  const cancel = async (path, signal = AbortSignal.abort(), method = 'GET') => {
    await assert.rejects(window.fetch(path, { signal, method }));
  };
  const failed = (path, method = 'GET', errorText = 'net::ERR_ABORTED') =>
    failure({ url: () => new URL(path, origin).href, method: () => method, failure: () => ({ errorText }) });
  return { cancel, failed, settle, record, frame, diagnostics };
}

test('only one matching cancellation is applied regardless of observation order', async () => {
  const f = await fixture();
  f.failed(inbox);
  await f.cancel(inbox);
  f.failed(inbox);
  await f.cancel('/api/channels');
  f.failed('/api/channels');
  f.settle();
  assert.deepEqual(f.diagnostics.cancelledReads.map(row => row.path), ['/api/channels/inbox', '/api/channels']);
  assert.equal(f.diagnostics.requestFailures.length, 1);
  assert.doesNotMatch(JSON.stringify(f.diagnostics), /private|threadId/);
});

test('matches aborted voice discovery reads only, never business requests', async () => {
  const f = await fixture();
  for (const path of ['/api/voice/capabilities', '/api/voice/options', '/api/voice/speech', '/api/voice/check']) {
    await f.cancel(path);
    f.failed(path);
  }
  f.failed('/api/voice/capabilities');
  f.settle();
  assert.deepEqual(f.diagnostics.cancelledReads.map(row => row.path), ['/api/voice/capabilities', '/api/voice/options']);
  assert.deepEqual(f.diagnostics.requestFailures.map(row => row.path), ['/api/voice/speech', '/api/voice/check', '/api/voice/capabilities']);
});

test('real failures, timeouts, other reads and writes cannot consume a cancellation', async () => {
  const f = await fixture();
  await f.cancel(inbox, AbortSignal.abort(new DOMException('timeout', 'TimeoutError')));
  await f.cancel(inbox, new AbortController().signal);
  f.record({ frame: {} }, origin + inbox, Date.now());
  f.record({ frame: f.frame }, origin + inbox, Date.now() - 2000);
  f.failed(inbox);
  for (const path of ['/api/channels?chatId=one', '/api/channels/inbox', '/api/servers', 'http://localhost:43210' + inbox]) {
    await f.cancel(path);
    f.failed(path);
  }
  f.settle();
  assert.equal(f.diagnostics.requestFailures.length, 5);
  assert.equal(f.diagnostics.cancelledReads.length, 0);
});

test('a valid cancellation never hides another thread, mutation or transport error', async () => {
  const f = await fixture();
  await f.cancel(inbox);
  f.failed(inbox.replace('one', 'two'));
  f.failed(inbox, 'POST');
  f.failed(inbox, 'GET', 'net::ERR_CONNECTION_RESET');
  f.settle();
  assert.equal(f.diagnostics.requestFailures.length, 3);
  assert.equal(f.diagnostics.cancelledReads.length, 0);
});
