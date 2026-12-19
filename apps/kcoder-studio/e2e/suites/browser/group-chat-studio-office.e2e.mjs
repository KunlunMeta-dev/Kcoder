import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs'
import { requireExecutable, runE2E, waitFor } from '../../harness/run-context.mjs'
import { startConfiguredMeeting, fillWizardMembers, groupProviderScript, openStudioGroup, setRoomCharter } from './group-chat-studio-fixture.mjs'

const pinnedText = 'OWNED_GROUP_DOCUMENT_READ_OK'
const pdfText = 'OWNED_GROUP_PDF_READ_OK'
const replacementText = 'OWNED_GROUP_DOCUMENT_REPLACED'
const held = [{ ready: () => false }]

function ownedPdf(text) {
  const stream = `BT /F1 14 Tf 72 720 Td (${text}) Tj ET\n`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(pdf)
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
    return offset
  })
  const crossReference = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  pdf += offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${crossReference}\n%%EOF\n`
  return pdf
}

function requestData(body) {
  return body.messages.flatMap(message => {
    const blocks = Array.isArray(message.content) ? message.content.map(block => block.text) : [message.content]
    return blocks.flatMap(text => {
      if (typeof text !== 'string') return []
      try { return [JSON.parse(text)] } catch { return [] }
    })
  })
}

function readDocument(requestNumber, reference, gate = []) {
  return [
    ...gate,
    { delta: { role: 'assistant', tool_calls: [{
      index: 0, id: `group-office-${requestNumber}`, type: 'function',
      function: { name: 'OfficeRead', arguments: JSON.stringify({ reference, limit: 1 }) },
    }] } },
    { finishReason: 'tool_calls' },
  ]
}

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-office',
  tier: 'full-integration',
  modelPolicy: 'Actual Native document parser with owned Electron and bounded offline Provider',
}, async context => {
  await requireExecutable('/usr/bin/pdftotext', 'trusted group PDF parser')
  let ordinary = false
  let officeRequests = 0
  let unissuedDenied = false
  let pinnedRead = false
  let pdfRead = false
  let replaced = false
  let replacementDenied = false
  let failure
  // Recorder summaries, minutes and consultation answers get scripted replies beside the members' script.
  const script = groupProviderScript(({ body, requestNumber, memberRequestNumber }) => {
    try {
      assert.ok(memberRequestNumber <= 6)
      const tools = body.tools.map(tool => tool.function.name)
      assert.ok(tools.includes('SubmitProposal'))
      const office = requestData(body).find(item => item?.kind === 'office_materials')
      if (!tools.includes('OfficeRead')) {
        assert.equal(office, undefined)
        ordinary = true
        return held
      }
      officeRequests++
      assert.equal(office?.materials.length, 2)
      const reference = office.materials.find(item => item.path === 'README.md')?.reference
      const pdfReference = office.materials.find(item => item.path === 'owned.pdf')?.reference
      assert.ok(reference && pdfReference)
      assert.equal(reference.revision, 1)
      assert.ok(reference.id && !reference.id.includes('/'))
      const results = body.messages.filter(message => message.role === 'tool')
      const latest = JSON.stringify(results.at(-1)?.content ?? '')
      if (officeRequests === 1) {
        return readDocument(requestNumber, { id: 'unissued-group-material', revision: 1 })
      }
      if (officeRequests === 2) {
        assert.match(latest, /GROUP_OFFICE_MATERIAL_UNAVAILABLE/)
        assert.ok(!latest.includes(pinnedText))
        unissuedDenied = true
        return readDocument(requestNumber, reference)
      }
      if (officeRequests === 3) {
        assert.ok(latest.includes(pinnedText))
        assert.ok(!latest.includes(replacementText))
        pinnedRead = true
        return readDocument(requestNumber, pdfReference)
      }
      if (officeRequests === 4) {
        assert.ok(latest.includes(pdfText))
        pdfRead = true
        return readDocument(requestNumber, reference, [{ ready: () => replaced }])
      }
      assert.equal(officeRequests, 5)
      assert.match(latest, /GROUP_OFFICE_MATERIAL_CHANGED/)
      assert.ok(!latest.includes(replacementText))
      replacementDenied = true
      return held
    } catch (error) {
      failure = error
      return held
    }
  })
  const model = await startApprovalModelFixture(context, {
    responseSteps: script.steps,
  })
  const { binarySha256, page, workbench, workspace } = await openStudioGroup(context, model, {}, { officeEnabled: true })
  const path = join(workspace, 'README.md')
  await writeFile(path, `# Material pinned at setup\n${pinnedText}\n`, 'utf8')
  await writeFile(join(workspace, 'owned.pdf'), ownedPdf(pdfText), 'utf8')
  const origin = new URL(page.url()).origin
  const rpc = await openPageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'office-room-observer')
  const init = await initializeRpc(rpc, 'office-room-observer', {
    integrationScopeV1: true, groupChatSetupV1: true, groupChatRuntimeV1: true, groupChatOfficeReadV1: true,
  })
  assert.equal(init.capabilities.experimental.groupChatOfficeReadV1, true)

  await workbench.getByTestId('group-chat-new').click()
  const wizard = page.getByTestId('group-chat-create')
  await fillWizardMembers(wizard, ['Architect', 'Document reviewer'])
  // Work modes live in each member's advanced settings, named after the member.
  const modes = wizard.getByRole('combobox', { name: /^(Member mode|成员模式)$/ })
  await expect(modes).toHaveCount(2)
  const mode = modes.nth(1)
  const reviewer = mode.locator('xpath=ancestor::div[p][1]')
  await expect(reviewer.getByText('Document reviewer', { exact: true })).toBeVisible()
  await mode.selectOption('kworker')
  await expect(reviewer.getByRole('button', { name: /^(Choose personal expert|选择个人专家)$/ })).toHaveCount(0)
  await wizard.getByRole('button', { name: /^(Create group|创建群聊)$/ }).click()
  await expect(wizard).toBeHidden()

  const room = workbench.getByTestId('group-chat-room')
  await setRoomCharter(page, room, {
    topic: 'Owned KWorker material', goal: 'Verify scoped OfficeRead', attachments: ['README.md', 'owned.pdf'],
  })
  const roomId = await room.getAttribute('data-room-id')
  assert.ok(roomId)
  const confirmed = await rpc.request('group/read', { roomId, limit: 1 })
  assert.equal(confirmed.room.members[1].profile.workMode, 'kworker')
  await startConfiguredMeeting(room)
  await waitFor(() => {
    if (failure) throw failure
    return ordinary && unissuedDenied && pinnedRead && pdfRead
  }, 18000, 'the actual Office and PDF parser reads and unissued reference rejection')
  await writeFile(path, `# Different material\n${replacementText}\n`, 'utf8')
  replaced = true
  await waitFor(() => {
    if (failure) throw failure
    return replacementDenied
  }, 10000, 'the pinned material identity rejection')
  await room.getByRole('button', { name: /^(Pause|暂停)$/ }).click()
  return { binarySha256, actualElectron: true, actualOfficeWorker: true,
    scopedKworkerOnly: true, unissuedReferenceDenied: unissuedDenied, restrictedPdfRead: pdfRead,
    pinnedMaterialRead: pinnedRead, replacementDenied, offlineProviderCalls: model.requests.length }
})
