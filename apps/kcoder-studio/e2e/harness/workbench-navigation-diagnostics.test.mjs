import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { observeWorkbenchNavigation } from './workbench-navigation-diagnostics.mjs';

const url = 'http://127.0.0.1:10870';
const warning = {
  type: () => 'warning',
  text: () => '[kcoder-rpc-failure] {code: -1, phase: runtime-session, reason: connection, targetId: local, connectionId: rpc-1-1}',
};

async function fixture() {
  const cdp = new EventEmitter();
  const page = new EventEmitter();
  let frame = { id: 'top', loaderId: 'outgoing' };
  let binding;
  cdp.send = async (method, input) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame } };
    if (method === 'Runtime.addBinding') binding = input.name;
  };
  cdp.detach = async () => {};
  page.context = () => ({ newCDPSession: async () => cdp });
  page.mainFrame = () => 'top-frame';
  const navigation = await observeWorkbenchNavigation(page, url);
  return {
    page, cdp, navigation,
    unload: () => cdp.emit('Runtime.bindingCalled', { name: binding, executionContextId: 7 }),
    warning: (executionContextId = 7) => cdp.emit('Runtime.consoleAPICalled', {
      type: 'warning', executionContextId, args: [{ value: '[kcoder-rpc-failure]' }],
    }),
    commit: () => {
      frame = { id: 'top', loaderId: 'incoming' };
      cdp.emit('Page.frameNavigated', { frame });
      return { ok: () => true, url: () => url };
    },
  };
}

const request = (errorText = 'net::ERR_ABORTED', pathname = '/api/servers') => ({
  method: () => 'GET', resourceType: () => 'fetch', frame: () => 'top-frame',
  url: () => url + pathname, failure: () => ({ errorText }),
});

test('only an aborted outgoing document read and its retiring RPC warning become navigation evidence', async () => {
  const { page, navigation, unload, warning: warn, commit } = await fixture();
  const servers = request();
  const disconnected = request('net::ERR_CONNECTION_RESET');
  const unrelated = request('net::ERR_ABORTED', '/api/config');
  for (const pending of [servers, disconnected, unrelated]) page.emit('request', pending);
  assert.equal(navigation.console(warning), false);
  await navigation.navigate('refresh', async () => {
    assert.equal(navigation.console(warning), false);
    unload();
    warn();
    assert.equal(navigation.console(warning), true);
    assert.equal(navigation.requestFailed(disconnected), false);
    assert.equal(navigation.requestFailed(unrelated), false);
    assert.equal(navigation.requestFailed(servers), true);
    const response = commit();
    const newRequest = request();
    page.emit('request', newRequest);
    assert.equal(navigation.requestFailed(newRequest), false);
    assert.equal(navigation.console(warning), false);
    return response;
  });
  const [observed] = navigation.snapshot().navigations;
  assert.equal(observed.cancelledRequests.length, 1);
  assert.equal(observed.retiredWarnings.length, 1);
  assert.equal(observed.cancelledRequests[0].loaderId, 'outgoing');
  assert.equal(observed.commit.loaderId, 'incoming');
  await navigation.close();
});

test('an identically worded warning from another context cannot pass the navigation assertion', async () => {
  const { navigation, unload, warning: warn, commit } = await fixture();
  await assert.rejects(navigation.navigate('refresh', async () => {
    unload();
    warn(20);
    navigation.console(warning);
    return commit();
  }), /only the retiring document/);
  await navigation.close();
});

test('the browser keeps the actual loader and cancellation status of directory reads', async () => {
  const { cdp, navigation, unload, commit } = await fixture();
  const start = (requestId, loaderId) => cdp.emit('Network.requestWillBeSent', {
    requestId, loaderId, frameId: 'top', request: { method: 'GET', url: `${url}/api/servers` },
  });
  start('old-request', 'outgoing');
  await navigation.navigate('refresh', async () => {
    unload();
    cdp.emit('Network.loadingFailed', { requestId: 'old-request', canceled: true, errorText: 'net::ERR_ABORTED' });
    return commit();
  });
  start('new-request', 'incoming');
  cdp.emit('Network.responseReceived', { requestId: 'new-request', response: { status: 200 } });
  cdp.emit('Network.loadingFinished', { requestId: 'new-request' });
  const { serverReads, navigations } = navigation.snapshot();
  assert.deepEqual(navigations[0].cdpRequestFailures, [serverReads[0].id]);
  assert.equal(serverReads[0].loaderId, 'outgoing');
  assert.equal(serverReads[0].failure.cancelled, true);
  assert.equal(serverReads[1].loaderId, 'incoming');
  assert.equal(serverReads[1].status, 200);
  assert.ok(serverReads[1].completedOrdinal > serverReads[0].failure.observedOrdinal);
  await navigation.close();
});

test('a refresh read is replaced only by a completed success on the same new document', async () => {
  const { cdp, page, navigation, unload, commit } = await fixture();
  await navigation.navigate('refresh', async () => { unload(); return commit(); });
  const start = (requestId, loaderId) => cdp.emit('Network.requestWillBeSent', {
    requestId, loaderId, frameId: 'top', request: { method: 'GET', url: `${url}/api/servers` },
  });
  const failed = request();
  const original = { stage: 'refresh', error: 'net::ERR_ABORTED', path: '/api/servers' };
  const other = { stage: 'refresh', error: 'net::ERR_CONNECTION_RESET', path: '/api/servers' };
  const failures = [original, other];
  page.emit('request', failed);
  start('new-aborted', 'incoming');
  cdp.emit('Network.responseReceived', { requestId: 'new-aborted', response: { status: 200 } });
  assert.equal(navigation.requestFailed(failed), false);
  cdp.emit('Network.loadingFailed', { requestId: 'new-aborted', canceled: true, errorText: 'net::ERR_ABORTED' });

  start('wrong-loader', 'outgoing');
  cdp.emit('Network.responseReceived', { requestId: 'wrong-loader', response: { status: 200 } });
  cdp.emit('Network.loadingFinished', { requestId: 'wrong-loader' });
  start('new-pending', 'incoming');
  cdp.emit('Network.responseReceived', { requestId: 'new-pending', response: { status: 200 } });
  assert.equal(navigation.confirmDirectoryRefreshCancellation('refresh', failures), failures);

  cdp.emit('Network.loadingFinished', { requestId: 'new-pending' });
  assert.deepEqual(navigation.confirmDirectoryRefreshCancellation('refresh', failures), [other]);
  assert.deepEqual(navigation.snapshot().navigations[0].replacedDirectoryRead,
    { originalFailure: original, loaderId: 'incoming', originalReadId: 1, completedReplacementId: 3 });
  assert.equal(failures.length, 2, 'the original request diagnostics are retained');
  await navigation.close();
});
