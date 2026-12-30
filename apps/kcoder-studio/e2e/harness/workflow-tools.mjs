import assert from 'node:assert/strict';
import { assertDefaultToolDiscovery } from './deferred-tools.mjs';

export async function assertWorkflowCatalog(rpc, threadId, mode) {
  const catalog = await rpc.request('tools/catalog', { threadId });
  assert.equal(catalog.truncated, false);
  const names = catalog.tools.map(tool => tool.name);
  if (mode === 'workflow_draft') assert.deepEqual(names, ['WorkflowDraft']);
  else assertDefaultToolDiscovery(names);
}
