import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { requireExecutable, runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, createStudioGroup, groupProviderScript } from './group-chat-studio-fixture.mjs'

const held = [{ ready: () => false }]
const content = "def typed(value: int) -> int:\n    return value\n\ntyped('bad')\n"
const sourceSha256 = createHash('sha256').update(content).digest('hex')

function diagnose(requestNumber, file_path) {
  return [
    { delta: { role: 'assistant', tool_calls: [{
      index: 0, id: `group-lsp-${requestNumber}`, type: 'function',
      function: { name: 'LSP', arguments: JSON.stringify({ file_path }) },
    }] } },
    { finishReason: 'tool_calls' },
  ]
}

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-lsp',
  tier: 'full-integration',
  modelPolicy: 'Actual restricted Pyright with owned Electron and bounded offline Provider',
}, async context => {
  await requireExecutable('/usr/bin/node', 'trusted group Python runtime')
  await requireExecutable('/usr/bin/pyright-langserver', 'trusted group Python language server')
  let attempted = 0
  let outsideDenied = false
  let typedDiagnostic = false
  let failure
  // Recorder summaries, minutes and consultation answers get scripted replies beside the members' script.
  const script = groupProviderScript(({ body, requestNumber, memberRequestNumber }) => {
    try {
      assert.ok(memberRequestNumber <= 6)
      const tools = body.tools.map(tool => tool.function.name)
      assert.ok(tools.includes('SubmitProposal') && tools.includes('LSP'))
      assert.ok(!tools.includes('WebSearch') && !tools.includes('WebFetch'))
      const prompt = JSON.stringify(body.messages.find(message => message.role === 'system')?.content ?? '')
      if (!prompt.includes('You are Member 1,')) return held
      const latest = body.messages.filter(message => message.role === 'tool').at(-1)?.content ?? ''
      attempted++
      if (attempted === 1) return diagnose(requestNumber, '../outside.py')
      if (attempted === 2) {
        assert.match(JSON.stringify(latest), /GROUP_LSP_SOURCE_UNAVAILABLE/)
        outsideDenied = true
        return diagnose(requestNumber, 'owned.py')
      }
      assert.equal(attempted, 3)
      const text = typeof latest === 'string' ? latest : latest[0]?.text
      assert.ok(text?.startsWith('{'), `Native LSP outcome ${text?.match(/^GROUP_LSP_[A-Z_]+/)?.[0] ?? 'unrecognized'}`)
      const diagnostic = JSON.parse(text)
      assert.equal(diagnostic.filePath, 'owned.py')
      assert.equal(diagnostic.sha256, sourceSha256)
      assert.ok(diagnostic.diagnostics.some(finding => finding.code === 'reportArgumentType'))
      typedDiagnostic = true
      return held
    } catch (error) {
      failure = error
      return held
    }
  })
  const model = await startApprovalModelFixture(context, {
    responseSteps: script.steps,
  })
  const { binarySha256, workbench, workspace } = await createStudioGroup(context, model, {
    topic: 'Owned room Python diagnostics', members: ['Scout', 'Reviewer'], webEnabled: false,
  })
  await writeFile(join(workspace, 'owned.py'), content, 'utf8')
  const room = workbench.getByTestId('group-chat-room')
  await startConfiguredMeeting(room)
  await waitFor(() => {
    if (failure) throw failure
    return outsideDenied && typedDiagnostic
  }, 18000, 'native read-only Python diagnostics on the exact source snapshot')
  await room.getByRole('button', { name: /^(Pause|暂停)$/ }).click()
  return { binarySha256, actualElectron: true, actualPyright: true, outsideDenied,
    typedDiagnostic, sourceSha256, offlineProviderCalls: model.requests.length }
})
