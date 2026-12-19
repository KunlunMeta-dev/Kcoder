import assert from 'node:assert/strict';

const unloadBinding = '__kcoderE2eWorkbenchBeforeUnload';
const retiredRpc = /^\[kcoder-rpc-failure\] \{code: -1, phase: runtime-session, reason: connection, targetId: local, connectionId: (rpc-\d+-\d+)\}$/;

/** Observe only teardown attributable to a navigation initiated by the test. */
export async function observeWorkbenchNavigation(page, gatewayBaseUrl) {
  const gateway = new URL(gatewayBaseUrl);
  const serversPath = `${gateway.pathname.replace(/\/+$/, '')}/api/servers`;
  const cdp = await page.context().newCDPSession(page);
  const navigations = [], inflight = new Map(), browserReads = new Map(), serverReads = [], postCommitAborts = [];
  let active, document, ordinal = 0;
  const onRequest = request => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && request.resourceType() === 'fetch' && request.frame() === page.mainFrame() &&
        url.origin === gateway.origin && url.pathname === serversPath && !url.search) {
      inflight.set(request, { ordinal: ++ordinal, loaderId: document?.loaderId });
    }
  };
  const onFinished = request => inflight.delete(request);
  const complete = request => {
    const started = inflight.get(request);
    inflight.delete(request);
    if (!started || request.failure()?.errorText !== 'net::ERR_ABORTED') return false;
    if (!active?.unload || started.loaderId !== active.fromLoaderId || started.ordinal >= active.unload.ordinal) {
      if (started.loaderId === document?.loaderId) postCommitAborts.push(started);
      return false;
    }
    active.cancelledRequests.push({ method: 'GET', path: serversPath, error: 'net::ERR_ABORTED',
      requestOrdinal: started.ordinal, observedOrdinal: ++ordinal, loaderId: started.loaderId });
    return true;
  };
  cdp.on('Page.frameNavigated', ({ frame }) => {
    if (frame.parentId) return;
    document = { loaderId: frame.loaderId, frameId: frame.id, ordinal: ++ordinal };
    if (active && frame.loaderId !== active.fromLoaderId) active.commit = document;
  });
  cdp.on('Runtime.bindingCalled', event => {
    if (event.name !== unloadBinding || !active || active.unload || document?.loaderId !== active.fromLoaderId) return;
    active.unload = { ordinal: ++ordinal, executionContextId: event.executionContextId };
  });
  cdp.on('Runtime.consoleAPICalled', event => {
    if (event.type !== 'warning' || !active || event.args[0]?.value !== '[kcoder-rpc-failure]') return;
    const observed = { ordinal: ++ordinal, executionContextId: event.executionContextId,
      retiredContext: event.executionContextId === active.unload?.executionContextId };
    active.cdpWarnings.push(observed);
    if (observed.retiredContext && !active.commit) active.warningOrdinals.push(observed.ordinal);
  });
  cdp.on('Network.requestWillBeSent', event => {
    const url = new URL(event.request.url);
    if (event.request.method !== 'GET' || event.frameId !== document?.frameId ||
        url.origin !== gateway.origin || url.pathname !== serversPath || url.search) return;
    const started = { id: serverReads.length + 1, ordinal: ++ordinal, loaderId: event.loaderId };
    serverReads.push(started);
    browserReads.set(event.requestId, started);
  });
  cdp.on('Network.responseReceived', event => {
    const started = browserReads.get(event.requestId);
    if (started) started.status = event.response.status;
  });
  cdp.on('Network.loadingFinished', event => {
    const started = browserReads.get(event.requestId);
    if (started) started.completedOrdinal = ++ordinal;
    browserReads.delete(event.requestId);
  });
  cdp.on('Network.loadingFailed', event => {
    const started = browserReads.get(event.requestId);
    browserReads.delete(event.requestId);
    if (!started) return;
    started.failure = { observedOrdinal: ++ordinal, cancelled: event.canceled === true, error: event.errorText };
    if (active) active.cdpRequestFailures.push(started.id);
  });
  try {
    await cdp.send('Page.enable');
    const { frame } = (await cdp.send('Page.getFrameTree')).frameTree;
    document = { loaderId: frame.loaderId, frameId: frame.id, ordinal: ++ordinal };
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Runtime.addBinding', { name: unloadBinding });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      if (window === window.top) addEventListener('beforeunload', () => window.${unloadBinding}(''), {capture:true});
    ` });
  } catch (error) { await cdp.detach(); throw error; }
  page.on('request', onRequest);
  page.on('requestfinished', onFinished);
  return {
    requestFailed: complete,
    console(message) {
      if (message.type() !== 'warning' || !active?.unload || active.commit) return false;
      const match = retiredRpc.exec(message.text());
      if (!match) return false;
      active.retiredWarnings.push({ connectionId: match[1], observedOrdinal: ++ordinal });
      return true;
    },
    async navigate(stage, action) {
      assert.equal(active, undefined, 'owned document navigations must be serial');
      const record = { stage, fromLoaderId: document?.loaderId, intentOrdinal: ++ordinal,
        cancelledRequests: [], retiredWarnings: [], warningOrdinals: [], cdpRequestFailures: [], cdpWarnings: [] };
      navigations.push(record);
      active = record;
      try {
        const response = await action();
        await cdp.send('Page.getFrameTree');
        assert.ok(response?.ok() && new URL(response.url()).origin === gateway.origin, 'owned same-origin navigation failed');
        assert.notEqual(record.fromLoaderId, record.commit?.loaderId, 'owned navigation must replace the main document');
        assert.ok(record.commit?.loaderId, 'owned main-frame navigation commit was not observed');
        if (record.cancelledRequests.length || record.retiredWarnings.length) {
          assert.ok(record.unload?.ordinal > record.intentOrdinal && record.commit.ordinal > record.unload.ordinal,
            'teardown needs a matching old document unload followed by a new document commit');
          assert.equal(record.warningOrdinals.length, record.retiredWarnings.length,
            'only the retiring document may emit an allowed RPC warning');
        }
        return response;
      } finally { active = undefined; }
    },
    confirmDirectoryRefreshCancellation(stage, failures) {
      const record = navigations.find(record => record.stage === stage);
      if (!record?.commit || !record.unload) return failures;
      const candidates = failures.filter(row => row.stage === stage && row.path === serversPath && row.error === 'net::ERR_ABORTED');
      const playwrightAborts = postCommitAborts.filter(row => row.loaderId === record.commit.loaderId && row.ordinal > record.commit.ordinal);
      const reads = serverReads.filter(row => row.loaderId === record.commit.loaderId && row.ordinal > record.commit.ordinal);
      const aborted = reads.filter(row => row.failure);
      if (candidates.length !== 1 || playwrightAborts.length !== 1 || aborted.length !== 1) return failures;
      const [original] = aborted;
      if (original.status !== 200 || !original.failure.cancelled || original.failure.error !== 'net::ERR_ABORTED') return failures;
      const replacement = reads.find(row => row.ordinal > original.failure.observedOrdinal && row.status === 200 && row.completedOrdinal && !row.failure);
      if (!replacement) return failures;
      record.replacedDirectoryRead = { originalFailure: candidates[0], loaderId: record.commit.loaderId,
        originalReadId: original.id, completedReplacementId: replacement.id };
      return failures.filter(row => row !== candidates[0]);
    },
    snapshot: () => ({ navigations, serverReads }),
    async close() {
      page.off('request', onRequest);
      page.off('requestfinished', onFinished);
      await cdp.detach();
    },
  };
}
