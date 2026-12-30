import { expect, test } from 'vitest'
import type { WorkbenchMessage } from '@/types/workbench'
import { workflowReferences, refreshedWorkflowReference } from './workflowReferences'
const message = (
  toolName: string,
  toolInput: Record<string, unknown>,
  toolOutput: unknown,
  extra = {}
) =>
  ({
    role: 'assistant',
    blocks: [{ id: 'call', type: 'tool', status: 'done', toolName, toolInput, toolOutput }],
    ...extra,
  }) as WorkbenchMessage
test('references come from successful tool results, never user text or failed calls', () => {
  expect(
    workflowReferences([
      message(
        'WorkflowDraft',
        {},
        JSON.stringify({ id: 'flow', title: 'Plan', savedVersion: 1, status: 'saved' }),
        { role: 'user' }
      ),
      { role: 'user', content: '{"definition_id":"forged","version":1}' } as WorkbenchMessage,
    ])
  ).toEqual([])
  const result = workflowReferences([
    message(
      'WorkflowDraft',
      {},
      {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ id: 'flow', title: 'Plan', savedVersion: 1, status: 'saved' }),
          },
        ],
      }
    ),
  ])
  expect(result[0]).toMatchObject({ id: 'flow', version: 1, title: 'Plan' })
})
test('deduplicates updates and pins execution version and run id, including resume activity', () => {
  const result = workflowReferences([
    message(
      'WorkflowDraft',
      {},
      JSON.stringify({ id: 'flow', title: 'Draft', status: 'draft', savedVersion: 1 })
    ),
    message(
      'Workflow',
      { definition_id: 'flow', version: 1 },
      JSON.stringify({ run_id: 'run-1', status: 'running' })
    ),
    message(
      'Workflow',
      { resume: 'run-1' },
      JSON.stringify({ run_id: 'run-1', status: 'running' })
    ),
  ])
  expect(result).toHaveLength(1)
  expect(result[0]).toMatchObject({ id: 'flow', version: 1, runId: 'run-1', activity: 'call' })
})
test('missing arguments produce a non-running conversation reference', () => {
  const result = workflowReferences([
    message(
      'Workflow',
      { definition_id: 'flow', version: 2 },
      JSON.stringify({ status: 'needs_input', missing_fields: [{ name: 'topic' }] })
    ),
  ])
  expect(result).toEqual([{ id: 'flow', version: 2, title: 'flow', needsInput: true }])
})

test('resume restores its saved canvas even when the original start message is absent', () => {
  const result = workflowReferences([
    message(
      'Workflow',
      { resume: 'run-1' },
      JSON.stringify({
        run_id: 'run-1',
        definition_id: 'flow',
        version: 2,
        title: 'Recovered',
        resumed: true,
      })
    ),
  ])
  expect(result).toEqual([
    { id: 'flow', version: 2, title: 'Recovered', runId: 'run-1', activity: 'call' },
  ])
  expect(
    workflowReferences([
      message(
        'Workflow',
        { resume: 'run-1' },
        JSON.stringify({ run_id: 'other', definition_id: 'flow', version: 2 })
      ),
    ])
  ).toEqual([])
})

test('open canvas follows a new execution without switching definition or version', () => {
  const selected = { id: 'flow', title: 'Flow', version: 3, runId: 'failed-run' }
  const next = { ...selected, runId: 'new-run' }
  expect(refreshedWorkflowReference(selected, [next])).toEqual(next)
  expect(refreshedWorkflowReference(selected, [{ ...next, version: 4 }])).toEqual(selected)
  expect(refreshedWorkflowReference(selected, [{ ...next, id: 'other' }])).toEqual(selected)
})

test('browsing definitions does not pin unrelated workflow cards', () => {
  const result = workflowReferences([
    ...['list', 'read', 'export', 'validate'].map(action =>
      message(
        'WorkflowDraft',
        { action },
        action === 'list'
          ? { items: [{ id: 'other', title: 'Other', savedVersion: 3 }] }
          : { id: 'other', title: 'Other', savedVersion: 3, status: 'saved' }
      )
    ),
    message(
      'WorkflowDraft',
      { action: 'save' },
      { id: 'mine', title: 'Mine', savedVersion: 1, status: 'saved' }
    ),
    message(
      'WorkflowDraft',
      { action: 'read' },
      { id: 'mine', title: 'Mine', savedVersion: 2, status: 'saved' }
    ),
  ])
  expect(result).toEqual([{ id: 'mine', title: 'Mine', version: 1 }])
})

test('deferred draft and run results preserve the same canvas as direct calls', () => {
  const deferred = (name: string, args: Record<string, unknown>, output: unknown) =>
    message('tool_execute', { tool_name: name, arguments: args }, output)
  const draft = { id: 'flow', title: 'Draft', status: 'saved', savedVersion: 2 }
  const publish = deferred('WorkflowDraft', { action: 'save' }, draft)
  const input = { definition_id: 'flow', version: 2 }
  const result = { run_id: 'run-2', status: 'running' }
  expect(workflowReferences([publish])).toEqual([{ id: 'flow', title: 'Draft', version: 2 }])
  expect(workflowReferences([publish, deferred('Workflow', input, result)])).toEqual(
    workflowReferences([message('Workflow', input, result)])
  )
  expect(workflowReferences([deferred('Workflow', input, { status: 'needs_input' })])).toEqual([
    { id: 'flow', version: 2, title: 'flow', needsInput: true },
  ])
  expect(
    workflowReferences([
      deferred('WorkflowDraft', { action: 'read' }, draft),
      deferred('other', input, result),
      message('tool_execute', { tool_name: 'Workflow', ...input }, result),
      message('tool_execute', { tool_name: 'WorkflowDraft', arguments: 'save' }, draft),
      message('tool_search', input, result),
    ])
  ).toEqual([])
})

test('legacy direct draft receipts still display when the original input is missing', () => {
  const published = message(
    'WorkflowDraft',
    {},
    { id: 'doc', title: 'Saved', savedVersion: 3, status: 'saved' }
  )
  const block = published.blocks?.[0]
  if (block?.type === 'tool') delete block.toolInput
  expect(workflowReferences([published])).toEqual([{ id: 'doc', title: 'Saved', version: 3 }])
})
