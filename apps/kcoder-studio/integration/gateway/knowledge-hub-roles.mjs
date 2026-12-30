// The caller owns a disposable server, four synthetic identities, and the RPC transport.
// Return only test labels and counts. Never retain server records or request parameters.
import { createHash, randomBytes, randomUUID } from 'node:crypto';

export const roleCapabilities = {
  knowledgeHubV1: true, knowledgeHubConsoleV1: true, knowledgeHubWriteV1: true,
  knowledgeHubQueryRewriteV1: true, knowledgeHubKbSettingsV1: true,
};

export async function verifyKnowledgeRoles(call, fixture, evidence = {}, observer = {}) {
  const { accounts, documents, workspaces, library, departments, query, baseUrl } = fixture;
  const checks = evidence.checks = {};
  const check = (name, value) => {
    if (!value) throw new Error('Knowledge role assertion failed: ' + name);
    checks[name] = true;
  };
  check('loopbackFixture', /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(baseUrl) &&
    typeof fixture.runId === 'string' && fixture.runId.length > 0);
  const roles = ['viewer', 'lead', 'unassigned', 'admin'];
  check('distinctUsers', new Set(roles.map(role => accounts[role].userId)).size === roles.length);
  check('multiPartFixture', documents.large.bytes > 512 * 1024 && documents.large.bytes <= 2 * 1024 * 1024);
  const connections = new Map();
  const request = async (method, params, denied = false) => {
    evidence.lastMethod = method;
    const reply = await call('knowledgeHub/' + method, params);
    const code = reply?.error?.data?.knowledgeHubError?.code;
    if (denied && (code === 'forbidden' || code === 'notFound')) return code;
    if (!denied && !reply?.error && reply?.result) return reply.result;
    const reason = ['forbidden','notFound','invalidRequest','incompatibleResponse','invalidCredentials',
      'conflict','unsupported','unreachable','sessionExpired','serverError'].includes(code) ? code :
      reply?.error ? 'rpcFailure' : 'unexpectedSuccess';
    throw new Error(method + ' ' + reason);
  };
  const read = (role, method, params = {}, denied) =>
    request(method, { connectionId: connections.get(role).connectionId, ...params }, denied);
  const consoleCall = async (role, action, input = {}, { write = false, denied = false } = {}) => {
    const c = connections.get(role);
    const result = await read(role, write ? 'console/write' : 'console/read', {
      action, expectedRevision: c.revision, workspaceId: c.activeWorkspaceId, input,
      ...(write && { operationId: randomUUID() }),
    }, denied);
    if (denied) return result;
    if (result.connectionId !== c.connectionId || result.connectionRevision !== c.revision ||
        result.workspaceId !== c.activeWorkspaceId) throw new Error('Unexpected knowledge scope');
    return result.data;
  };
  const kbId = library.primary;
  const download = (role, doc, offset = 0, downloadId, denied = false) =>
    consoleCall(role, 'download', { docId: doc.docId, offset, ...(downloadId && { downloadId }) }, { denied });
  const verifyBytes = async (role, key) => {
    const doc = documents[key];
    const hash = createHash('sha256');
    let offset = 0, downloadId;
    while (offset < doc.bytes) {
      const part = await download(role, doc, offset, downloadId);
      const bytes = Buffer.from(part.base64, 'base64');
      check(role + key + 'Part', part.offset === offset && part.total === doc.bytes &&
        part.downloadId && (!downloadId || part.downloadId === downloadId) &&
        bytes.length === Math.min(512 * 1024, doc.bytes - offset));
      hash.update(bytes);
      offset += bytes.length;
      downloadId = part.downloadId;
    }
    check(role + key + 'Original', hash.digest('hex') === doc.sha256);
  };
  const search = role => read(role, 'search/test', {
    kbIds: [kbId], query, topK: 10, mode: 'hybrid', rerank: false, queryRewrite: false,
  });
  const withoutAccess = async stage => {
    const list = await read('unassigned', 'kb/list');
    check(stage + 'Hidden', !list.items.some(row => row.id === kbId));
    await read('unassigned', 'kb/read', { kbId }, true);
    await read('unassigned', 'doc/read', { docId: documents.public.docId }, true);
    await download('unassigned', documents.public, 0, undefined, true);
    checks[stage + 'Denied'] = true;
  };
  const userId = accounts.unassigned.userId;
  const grants = async () => (await consoleCall('admin', 'grants', { kbId })).items
    .filter(row => row.subjectType === 'user' && row.subjectId === userId);
  let grantId;
  const revoke = async () => {
    const id = grantId;
    grantId = undefined; // A lost receipt must not repeat a write.
    await consoleCall('admin', 'removeGrant', { kbId, grantId: id }, { write: true });
  };
  try {
    evidence.phase = 'login';
    for (const role of roles) {
      const { username, password, userId: expectedUser } = accounts[role];
      const { connection: c } = await request('account/login', { baseUrl, username, password });
      connections.set(role, c);
      check(role + 'Scope', c.principal.userId === expectedUser && c.activeWorkspaceId === workspaces.primary &&
        !c.principal.mustChangePassword && c.state === 'active');
    }
    check('separateConnections', new Set([...connections.values()].map(c => c.connectionId)).size === roles.length);
    evidence.phase = 'departments';
    const hierarchy = await consoleCall('admin', 'departments');
    check('parentChildDepartment', hierarchy.items.some(d => d.id === departments.child && d.parentId === departments.parent));
    const members = await consoleCall('admin', 'departmentMembers', { departmentId: departments.parent });
    check('departmentLead', members.items.some(m => m.userId === accounts.lead.userId && m.position === 'head'));
    const editor = await read('lead', 'kb/read', { kbId });
    const reader = await read('viewer', 'kb/read', { kbId });
    check('headCanEditOnly', editor.knowledgeBase.access.canEdit && !editor.knowledgeBase.access.canManage);
    check('memberReadOnly', reader.knowledgeBase.access.canRead && !reader.knowledgeBase.access.canUpload);
    await consoleCall('lead', 'grants', { kbId }, { denied: true });
    await consoleCall('viewer', 'audit', { limit: 1 }, { denied: true });
    await consoleCall('viewer', 'kbPolicy', { kbId }, { denied: true });
    checks.managementDenied = true;
    const audit = await consoleCall('admin', 'audit', { limit: 2 });
    check('adminAudit', audit.items.length > 0 && audit.items.every(row => typeof row.id === 'string' &&
      row.id.length && row.action && !('details' in row || 'ip' in row || 'requestId' in row)));
    evidence.phase = 'classification';
    const visibleIds = [documents.public.docId, documents.large.docId];
    const listing = await read('viewer', 'doc/list', { kbId });
    check('listRespectsClearance', listing.items.length === 2 && listing.items.every(row => visibleIds.includes(row.id)));
    const batch = await read('viewer', 'doc/statusBatch', { docIds: [...visibleIds, documents.restricted.docId] });
    check('batchHidesRestricted', batch.items.length === 2 && batch.missing.includes(documents.restricted.docId));
    for (const method of ['doc/read', 'doc/preview', 'chunk/list'])
      await read('viewer', method, { docId: documents.restricted.docId }, true);
    await download('viewer', documents.restricted, 0, undefined, true);
    checks.restrictedContentDenied = true;
    await read('lead', 'kb/read', { kbId: library.crossWorkspace }, true);
    await download('lead', documents.crossWorkspace, 0, undefined, true);
    checks.otherWorkspaceDenied = true;
    await verifyBytes('viewer', 'public');
    await verifyBytes('viewer', 'large');
    await verifyBytes('lead', 'restricted');
    evidence.phase = 'search';
    const viewerResults = await search('viewer');
    check('filteredSearch', viewerResults.hits.length > 0 && viewerResults.hits.every(hit => visibleIds.includes(hit.docId)));
    evidence.phase = 'grant';
    await withoutAccess('before');
    check('noPriorGrant', (await grants()).length === 0);
    const grant = await consoleCall('admin', 'setGrant', {
      kbId, body: { subjectType: 'user', subjectId: userId, role: 'viewer', includeSubtree: false },
    }, { write: true });
    check('ownedGrant', grant.subjectType === 'user' && grant.subjectId === userId && grant.role === 'viewer' && grant.id);
    grantId = grant.id;
    const effective = await consoleCall('admin', 'effectiveAccess', { kbId, userId });
    check('effectiveReadOnly', effective.userId === userId && effective.canRead && !effective.canEdit && !effective.canManage);
    await verifyBytes('unassigned', 'public');
    await download('unassigned', documents.restricted, 0, undefined, true);
    const authorized = await search('unassigned');
    const handle = authorized.hits[0]?.citationHandle;
    check('authorizedCitation', handle && (await request('citation/resolve', { handle })).available);
    const first = await download('unassigned', documents.large);
    check('firstPartBeforeRevoke', first.offset === 0 && Buffer.from(first.base64, 'base64').length === 512 * 1024);
    if (observer.openPreview) {
      evidence.phase = 'preview';
      await observer.openPreview(connections.get('admin').connectionId, connections.get('unassigned').connectionId,
        kbId, documents.public.docId);
      checks.browserPreviewOpened = true;
    }
    evidence.phase = 'revoke';
    await revoke();
    check('grantRemoved', (await grants()).length === 0);
    await download('unassigned', documents.large, 512 * 1024, first.downloadId, true);
    checks.continuationDenied = true;
    await withoutAccess('after');
    const citation = await request('citation/resolve', { handle });
    check('oldCitationDenied', citation.available === false && !citation.content);
    if (observer.verifyRevoked) {
      evidence.phase = 'revoked-preview';
      await observer.verifyRevoked();
      checks.browserPreviewCleared = true;
    }
    await verifyBytes('viewer', 'public');
    if (observer.registerSecret) {
      await verifyTemporaryAdministration({ evidence, request, consoleCall, connections, check,
        baseUrl, registerSecret: observer.registerSecret });
    }
    evidence.phase = 'verified';
  } finally {
    const cleanupErrors = [];
    if (grantId) try { await revoke(); } catch { cleanupErrors.push('grant'); }
    for (const [role, c] of connections) {
      try {
        const res = await request('account/logout', { connectionId: c.connectionId, expectedRevision: c.revision });
        if (res.serverConfirmed !== true) cleanupErrors.push(role);
      } catch { cleanupErrors.push(role); }
    }
    evidence.cleanupErrors = cleanupErrors;
    if (cleanupErrors.length) throw new Error('Unconfirmed synthetic grant or login cleanup');
    checks.sessionsRevoked = connections.size === roles.length;
  }
  return evidence;
}

// Page owned by the registered Chromium harness or the isolated Windows actor.
export function observeRolePreview(page, baseUrl, evidence) {
  const preview = page.getByTestId('knowledge-hub-preview');
  const activate = async id => {
    await page.getByTestId('knowledge-hub-source').click({ timeout: 30_000 });
    await page.getByTestId('knowledge-hub-source-connection-' + id).click({ timeout: 10_000 });
  };
  let downloads = 0;
  page.on('download', () => { downloads++; });
  return {
    async openPreview(adminId, connectionId, kbId, docId) {
      await page.goto(baseUrl + '/knowledge-hub', { waitUntil: 'domcontentloaded' });
      await activate(adminId);
      await page.getByTestId('knowledge-hub-kb-' + kbId).click();
      await page.getByTestId('knowledge-hub-console-open').click();
      const consoleDialog = page.getByTestId('knowledge-hub-console');
      evidence.adminSections = [];
      for (const [section, panel, selector] of [
        ['account', 'account', 'input'],
        ['workspace', 'workspace-policy', 'input'],
        ['users', 'user-admin', 'li'],
        ['departments', 'departments', 'h3'],
        ['grants', 'grants', 'li'],
        ['policy', 'kb-policy', 'form'],
        ['models', 'model-admin', 'li'],
        ['system', 'server-system', 'dl'],
        ['audit', 'server-audit', 'tbody tr'],
      ]) {
        evidence.phase = 'admin-' + section;
        await consoleDialog.getByTestId('knowledge-console-' + section).click({ timeout: 8_000 });
        const area = consoleDialog.getByTestId('knowledge-hub-' + panel);
        if (section === 'models') {
          await area.getByRole('combobox').first().click();
          await page.getByRole('listbox').getByRole('option', { name: /^(嵌入|Embedding)$/i }).click({ timeout: 8_000 });
        }
        await area.locator(selector).first().waitFor({ state: 'visible', timeout: 8_000 });
        evidence.adminSections.push(section);
      }
      await page.keyboard.press('Escape');
      await consoleDialog.waitFor({ state: 'detached' });
      evidence.phase = 'member-preview';
      await activate(connectionId);
      await page.getByTestId('knowledge-hub-kb-' + kbId).click();
      await page.getByTestId('knowledge-hub-doc-' + docId).click();
      await preview.waitFor({ state: 'visible' });
      if (!(await preview.textContent())?.trim()) throw Error('The initial preview was empty');
    },
    async verifyRevoked() {
      const dialog = page.getByTestId('knowledge-hub-document-dialog');
      await dialog.getByRole('button', { name: /^(下载原文件|Download original)$/ }).click();
      const denied = page.getByTestId('knowledge-hub-access-denied');
      await page.getByTestId('knowledge-hub-doc-download-error').or(denied).first().waitFor({ state: 'visible' });
      evidence.retainedPreview = await preview.count() > 0;
      if (downloads || evidence.retainedPreview || await dialog.count()) throw Error('A revoked document remained available');
      if (!['notFound', 'forbidden', 'clearanceRequired'].includes(await denied.getAttribute('data-failure-kind')))
        throw Error('Expected an explicit loss of access');
      await page.getByTestId('knowledge-hub-kbs-empty').waitFor();
    },
  };
}

// Every mutable resource below is checked against this run's random identifier.
// Never retry an unacknowledged mutation, including during cleanup.
async function verifyTemporaryAdministration({ evidence, request, consoleCall, connections, check, baseUrl, registerSecret }) {
  const unique = 'kcqa-' + randomUUID().replaceAll('-', '').slice(0, 16);
  const initial = connections.get('admin');
  const write = (action, input) => {
    evidence.phase = action;
    return consoleCall('admin', action, input, { write: true });
  };
  const refresh = async role => {
    const original = connections.get(role);
    const { connections: rows } = await request('connection/list', {});
    const current = rows.find(c => c.connectionId === original.connectionId);
    if (!current || current.principal.userId !== original.principal.userId) throw Error('Changed test owner');
    connections.set(role, current);
    return current;
  };
  const secret = () => {
    const value = randomBytes(24).toString('hex') + 'aA9!';
    registerSecret(value);
    return value;
  };
  let workspaceId, userId, departmentId, modelId, finished = false;
  const ownedWorkspace = async () => {
    const current = await refresh('admin');
    if (current.activeWorkspaceId !== workspaceId) throw Error('Unexpected workspace scope');
    return current;
  };
  const cleanup = async () => {
    if (modelId) {
      const current = (await consoleCall('admin', 'models')).items.find(row => row.id === modelId);
      check('temporaryModelIdentity', current?.name === unique && !current.isDefault);
      await write('deleteModel', { modelId });
      check('temporaryModelRemoved', !(await consoleCall('admin', 'models')).items.some(row => row.id === modelId));
    }
    if (connections.has('temporary')) {
      const current = await refresh('temporary');
      connections.delete('temporary');
      const signedOut = await request('account/logout', { connectionId: current.connectionId, expectedRevision: current.revision });
      check('temporarySessionClosed', signedOut.serverConfirmed === true);
    }
    if (userId) {
      const user = await consoleCall('admin', 'user', { userId });
      check('temporaryIdentity', user.username === unique);
      await write('deleteUser', { userId });
      check('temporaryUserRemoved', !(await consoleCall('admin', 'users', { q: unique })).items.some(row => row.id === userId));
    }
    if (workspaceId) {
      const c = await refresh('admin');
      if (c.activeWorkspaceId !== workspaceId) {
        const { connection } = await request('workspace/select', {
          connectionId: c.connectionId, expectedRevision: c.revision, workspaceId,
        });
        connections.set('admin', connection);
      }
      const scope = await ownedWorkspace();
      check('temporaryScopeBeforeRemoval', scope.workspaces.some(row => row.id === workspaceId && row.name === unique));
      await write('deleteWorkspace', {});
      check('temporaryWorkspaceRemoved', !(await refresh('admin')).workspaces.some(row => row.id === workspaceId));
    }
  };
  try {
    // A synthetic embedding endpoint must run inside the server's own loopback.
    // Never copy a live credential or probe a catalog default on the public network.
    const models = (await consoleCall('admin', 'models', { type: 'embedding' })).items;
    const fixtureModel = models.find(row => row.provider === 'openai' && row.type === 'embedding'
      && row.dimension === 1536 && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}(?:\/v1)?\/?$/.test(row.baseUrl));
    check('ownedEmbeddingTarget', Boolean(fixtureModel));
    const draft = { name: unique, model: fixtureModel.model, provider: 'openai', type: 'embedding',
      dimension: 1536, contextWindow: 0, isDefault: false, baseUrl: fixtureModel.baseUrl, apiKey: secret() };
    const probe = await write('testModelDraft', { body: draft });
    check('draftProbe', probe.ok && probe.dimension === 1536);
    const model = await write('createModel', { body: draft });
    check('createdModel', model.id && model.name === unique && !models.some(row => row.id === model.id));
    modelId = model.id;
    check('credentialRedacted', model.hasApiKey && !JSON.stringify(model).includes(draft.apiKey));
    const saved = await write('testModel', { modelId });
    check('savedProbe', saved.ok && saved.dimension === 1536);
    const changedModel = await write('updateModel', { modelId, body: { type: 'embedding', contextWindow: 2048 } });
    check('modelUpdateRetainsKey', changedModel.contextWindow === 2048 && changedModel.hasApiKey);
    const cleared = await write('updateModel', { modelId, body: { apiKey: '', contextWindow: 0 } });
    check('modelReset', !cleared.hasApiKey && cleared.contextWindow === 0);
    const created = await write('createWorkspace', { body: { name: unique } });
    check('newWorkspace', created.id && created.name === unique && !initial.workspaces.some(row => row.id === created.id));
    workspaceId = created.id;
    const c = await refresh('admin');
    check('newMembershipVisible', c.workspaces.some(row => row.id === workspaceId && row.name === unique));
    const selected = await request('workspace/select', {
      connectionId: c.connectionId, expectedRevision: c.revision, workspaceId,
    });
    connections.set('admin', selected.connection);
    await ownedWorkspace();
    const updated = await write('updateWorkspace', { body: { description: unique } });
    check('workspaceEdited', updated.description === unique);
    await ownedWorkspace();
    const user = await write('createUser', { body: {
      username: unique, password: secret(), displayName: unique, email: '', role: 'user', clearance: 0,
      workspaces: [{ workspaceId, role: 'viewer' }],
    } });
    check('newUser', user.id && user.username === unique && ![...connections.values()].some(row => row.principal.userId === user.id));
    userId = user.id;
    const changed = await write('updateUser', { userId, body: { displayName: 'Updated ' + unique, clearance: 1 } });
    check('userEdited', changed.clearance === 1 && changed.displayName === 'Updated ' + unique);
    await write('setWorkspaceMember', { userId, body: { role: 'editor' } });
    const members = await consoleCall('admin', 'workspaceMembers');
    check('memberEdited', members.items.some(row => row.userId === userId && row.role === 'editor'));
    const dept = await write('createDepartment', { body: { name: unique } });
    check('newDepartment', dept.id && dept.name === unique && dept.workspaceId === workspaceId);
    departmentId = dept.id;
    const renamed = await write('updateDepartment', { departmentId, body: { name: unique + '-unit' } });
    check('departmentEdited', renamed.name === unique + '-unit');
    await write('setDepartmentMember', { departmentId, userId, body: { position: 'head', primary: true } });
    const assigned = await consoleCall('admin', 'departmentMembers', { departmentId });
    check('departmentMembershipReadBack', assigned.items.some(row =>
      row.userId === userId && row.primary && row.position === 'head'));
    const reset = await write('resetPassword', { userId, body: { generate: true } });
    if (!reset.temporaryPassword) throw Error('No one-time password in the receipt');
    registerSecret(reset.temporaryPassword);
    const { connection } = await request('account/login', { baseUrl, username: unique, password: reset.temporaryPassword });
    connections.set('temporary', connection);
    check('forcedChange', connection.principal.userId === userId && connection.principal.mustChangePassword);
    await consoleCall('temporary', 'changePassword', {
      body: { currentPassword: reset.temporaryPassword, newPassword: secret() },
    }, { write: true });
    check('passwordChangedWithoutRelogin', !(await refresh('temporary')).principal.mustChangePassword);
    const profile = await consoleCall('temporary', 'updateAccount', {
      body: { displayName: unique, defaultWorkspaceId: workspaceId },
    }, { write: true });
    check('selfProfileUpdated', profile.id === userId && profile.defaultWorkspaceId === workspaceId &&
      (await refresh('temporary')).principal.displayName === unique);
    await write('removeDepartmentMember', { departmentId, userId });
    check('departmentMemberRemoved', !(await consoleCall('admin', 'departmentMembers', { departmentId })).items.length);
    await write('deleteDepartment', { departmentId });
    check('departmentRemoved', !(await consoleCall('admin', 'departments')).items.some(row => row.id === departmentId));
    await write('removeWorkspaceMember', { userId });
    check('workspaceMembershipRemoved', !(await consoleCall('admin', 'workspaceMembers')).items.some(row => row.userId === userId));
    finished = true;
  } finally {
    const phase = evidence.phase;
    try { await cleanup(); }
    finally { if (!finished) evidence.phase = phase; }
  }
}
