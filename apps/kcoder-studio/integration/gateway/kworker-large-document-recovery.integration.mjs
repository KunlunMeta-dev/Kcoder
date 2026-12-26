import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import { startApprovalModelFixture } from '../../e2e/harness/approval-model.mjs';
import { startGateway, waitForGatewayRpcToken } from '../../e2e/harness/gateway.mjs';
import { closeRpcAndWait, gatewayRpcUrl, initializeRpc, openRpc } from '../../e2e/harness/rpc.mjs';
import { repoRoot, requireExecutable, runIntegration, waitFor } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';

const presentation = { version: 1, studioWorkMode: 'kworker' };
const filename = 'owned-office-report.docx';
const exception = 'OWNED_OFFICE_SCRIPT_EXCEPTION';
const complete = 'OWNED_OFFICE_DOCUMENT_RECOVERED';
const paragraphs = 70_000;

function documentScript(marker) {
  return `from pathlib import Path
from xml.sax.saxutils import escape
from zipfile import ZIP_STORED, ZipFile

target = Path(${JSON.stringify(filename)})
stage = Path('owned-office-report.new')
content_types = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
relationships = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
intro = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
with ZipFile(stage, 'x', compression=ZIP_STORED) as document:
    document.writestr('[Content_Types].xml', content_types)
    document.writestr('_rels/.rels', relationships)
    with document.open('word/document.xml', 'w') as body:
        body.write(intro.encode())
        for index in range(${paragraphs}):
            text = escape(f'{${JSON.stringify(marker)}} {index + 1:06d} owned office report row, synthetic data for bounded file readback.')
            body.write(f'<w:p><w:r><w:t>{text}</w:t></w:r></w:p>'.encode())
        body.write(b'</w:body></w:document>')
stage.replace(target)
print('OWNED_KWORKER_LARGE_DOCUMENT_READY')`;
}

function toolStep(id, code) {
  return [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function',
    function: { name: 'REPL', arguments: JSON.stringify({ language: 'python', code, timeout: 30 }) } }] }, finishReason: 'tool_calls' }];
}

await runIntegration(import.meta.url, {
  testId: 'linux-kworker-large-document-script-recovery', tier: 'manual-live',
  modelPolicy: 'Actual Linux Gateway, Native KWorker and Python tool, three deterministic loopback responses with no external model or send. Large ZIP/XML document and bounded local reads after a cold reconnect.',
}, async context => {
  assert.equal(process.platform, 'linux');
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN ?? resolve(repoRoot, 'target/debug/kcoder'), 'owned Native CLI');
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'kworker-large-document' });
  const firstVersion = 'OWNED_OFFICE_ORIGINAL';
  const replacement = 'OWNED_OFFICE_REPLACED';
  const model = await startApprovalModelFixture(context, { responseSteps: ({ body, requestNumber }) => {
    if (requestNumber === 1) return toolStep('owned-script-exception', `raise RuntimeError('${exception}')`);
    const results = (body.messages ?? []).filter(message => message.role === 'tool');
    if (requestNumber === 2) {
      assert.ok(JSON.stringify(results).includes(exception), 'the original script exception must reach the next model request');
      return toolStep('owned-recovered-document', documentScript(firstVersion));
    }
    assert.equal(requestNumber, 3, 'only the original KWorker turn invokes the local model');
    assert.ok(JSON.stringify(results).includes('OWNED_KWORKER_LARGE_DOCUMENT_READY'));
    return [{ delta: { role: 'assistant', content: complete }, finishReason: 'stop' }];
  } });
  const profile = context.pathInState('profile');
  const settings = await context.writeStateJson('profile/settings.json', { active_provider: 'fixture', permission_mode: 'bypass', max_retries: 0,
    integrations: { office: { enabled: false }, connectivity: { enabled: false }, services: { enabled: false } },
    memory: { observer_mode: 'disabled', structured_enabled: false, legacy_prompt_enabled: false }, session_memory: { enabled: false },
    tools: { profile: 'full', luna: { allowed: ['REPL'] }, studio: { kworker: ['REPL'] } },
    providers: { fixture: { api_format: 'openai_chat_completions', endpoint: model.baseUrl,
      default_model: 'fixture', authentication: { mode: 'none' }, no_proxy: true, discover_models: false,
      context_window_tokens: 128000, output_headroom_tokens: 1024, max_output_tokens: 1024 } } });
  const serversFile = await context.writeStateJson('servers.json', [{ id: 'local', label: 'Owned Linux KWorker', transport: 'local', command: binary, settingsFile: settings, workspace }]);
  const gatewayOptions = { workspace, serversFile, kcoderBin: binary, env: { KCODER_CONFIG_DIR: profile } };
  const connect = async (label) => {
    const gateway = await startGateway(context, { ...gatewayOptions, label });
    const rpc = await openRpc(gatewayRpcUrl(gateway, 'local', await waitForGatewayRpcToken(context, gateway)));
    context.addCleanup(`close ${label} RPC`, () => closeRpcAndWait(rpc));
    const init = await initializeRpc(rpc, label, { studioWorkModesV1: true });
    assert.equal(init.cwd, workspace);
    assert.equal(init.capabilities.experimental.studioWorkModesV1, true);
    return rpc;
  };
  const owner = await connect('owned-kworker-before-reconnect');
  const { thread } = await owner.request('thread/start', { cwd: workspace, studioWorkMode: 'kworker' });
  assert.equal(thread.studioWorkMode, 'kworker');
  const { turn } = await owner.request('turn/start', { threadId: thread.id, clientMessageId: 'owned-office-large-once',
    clientPresentation: presentation, input: [{ type: 'text', text: 'OWNED_LARGE_OFFICE_REPORT' }] });
  const done = await owner.waitFor(message => message.method === 'turn/completed' && message.params?.threadId === thread.id
    && message.params?.turnId === turn.id, 45000, 'owned KWorker recovery turn');
  assert.equal(done.params.turn.status, 'completed', JSON.stringify(done.params.error));
  const toolStatus = id => owner.messages().find(message => message.method === 'item/completed'
    && message.params?.threadId === thread.id && message.params?.turnId === turn.id && message.params?.item?.id === id)?.params.item.status;
  assert.equal(toolStatus('owned-script-exception'), 'failed');
  assert.equal(toolStatus('owned-recovered-document'), 'completed');
  assert.ok((await owner.request('thread/read', { threadId: thread.id })).messages.some(message => message.role === 'assistant' && message.content.includes(complete)));
  assert.equal(model.requests.length, 3);

  const read = async (rpc, offset, revision) => {
    const response = await rpc.request('device/execute', { command_key: 'workspace_read_file_chunk', path: workspace,
      args: [filename, String(offset)], ...(revision ? { expected_revision: revision } : {}) });
    assert.equal(response.success, true, response.stderr);
    const chunk = typeof response.stdout === 'string' ? JSON.parse(response.stdout) : response.stdout;
    assert.equal(chunk.offset, offset);
    if (revision) assert.equal(chunk.revision, revision);
    return chunk;
  };
  const first = await read(owner, 0);
  assert.ok(first.size > 8 * 1024 * 1024 && !first.eof);
  const expectedSha = await fileSha(resolve(workspace, filename));
  await closeRpcAndWait(owner);
  await context.stopOwned('owned-kworker-before-reconnect');

  const recovered = await connect('owned-kworker-after-reconnect');
  const resumed = await recovered.request('thread/resume', { threadId: thread.id });
  assert.equal(resumed.thread.id, thread.id);
  assert.equal(resumed.thread.studioWorkMode, 'kworker');
  const copy = async (chunk) => {
    const hash = createHash('sha256');
    const size = chunk.size;
    const revision = chunk.revision;
    let offset = 0;
    let chunks = 0;
    while (true) {
      assert.equal(chunk.size, size);
      const bytes = Buffer.from(chunk.content_base64, 'base64');
      assert.ok(bytes.length > 0 && chunks < 100);
      hash.update(bytes);
      offset += bytes.length;
      chunks++;
      if (chunk.eof) break;
      chunk = await read(recovered, offset, revision);
    }
    assert.equal(offset, size);
    return { bytes: size, chunks, sha256: hash.digest('hex'), revision };
  };
  const original = await copy(first);
  assert.equal(original.sha256, expectedSha);
  const validator = await requireExecutable('/usr/bin/python3', 'local document verifier');
  const runPython = async (label, code) => {
    const child = context.spawnOwned(label, validator, ['-c', code], { cwd: workspace, env: context.isolatedEnvironment() });
    await waitFor(() => child.exitCode !== null, 15000, label, 50, context.abortSignal);
    assert.equal(child.exitCode, 0);
  };
  await runPython('validate-original-office-document', verifyDocument(firstVersion));
  await runPython('replace-only-owned-document', documentScript(replacement));
  await assert.rejects(read(recovered, Buffer.from(first.content_base64, 'base64').length, first.revision), /workspace_file_changed/i);
  const second = await copy(await read(recovered, 0));
  assert.notEqual(second.revision, original.revision);
  assert.notEqual(second.sha256, original.sha256);
  assert.equal(second.sha256, await fileSha(resolve(workspace, filename)));
  await runPython('validate-replacement-office-document', verifyDocument(replacement));
  assert.equal(model.requests.length, 3, 'cold recovery and file export never replay the generating turn');
  const evidence = { scriptExceptionObservedAndRecovered: true, coldWorkspaceAndThreadReopened: true,
    original, replacement: second, staleContinuationRefused: true, originalAndReplacementXmlVerified: true,
    ownedLoopbackModelRequests: model.requests.length, nativeWidgetIsolationTested: false };
  await context.writeArtifactJson('kworker-large-document.json', evidence);
  return evidence;
});

function verifyDocument(marker) {
  return `from xml.etree import ElementTree
from zipfile import ZipFile
with ZipFile(${JSON.stringify(filename)}) as document:
    assert document.testzip() is None
    root = ElementTree.fromstring(document.read('word/document.xml'))
    elements = root.findall('.//{http://schemas.openxmlformats.org/wordprocessingml/2006/main}t')
    assert len(elements) == ${paragraphs}
    assert elements[0].text.startswith(${JSON.stringify(marker)} + ' 000001')
    assert elements[-1].text.startswith(${JSON.stringify(marker)} + ' 070000')`;
}

async function fileSha(path) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}
