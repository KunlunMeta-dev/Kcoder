import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import fixtures from '../../../../../../tests/fixtures/integrations/knowledge/contract-fixtures.json'
import { KnowledgeIntegrationClient } from './client'
import { BusinessSubscriptions } from './BusinessSubscriptions'
afterEach(async () => {
  cleanup()
  await i18n.changeLanguage('zh-CN')
})

it('shows the original inbox output and failure states without loading or creating subscriptions', async () => {
  await i18n.changeLanguage('en')
  const run = {
    ...fixtures.AutomationRun.valid[0].value,
    status: 'failed' as const,
    deliveryStatus: 'failed' as const,
    artifactRefs: [],
    output: 'Original retained run output',
  }
  const client = new KnowledgeIntegrationClient(
    { ...run.owner, identityGeneration: '1', targetRevision: '1' },
    { call: vi.fn(), management: vi.fn() }
  )
  const runs = vi.spyOn(client, 'listRuns').mockResolvedValue({ items: [run], nextCursor: null })
  const subscriptions = vi.spyOn(client, 'listSubscriptions')
  const create = vi.spyOn(client, 'saveSubscription')
  render(<BusinessSubscriptions client={client} view="inbox" />)
  await screen.findByText('Original retained run output')
  expect(screen.getByText('Failed')).toBeInTheDocument()
  expect(screen.getByText('Delivery failed')).toBeInTheDocument()
  expect(runs).toHaveBeenCalledOnce()
  expect(subscriptions).not.toHaveBeenCalled()
  expect(create).not.toHaveBeenCalled()
  expect(screen.queryByTestId('subscription-form-toggle')).not.toBeInTheDocument()
  client.dispose()
})

it.each([
  {
    locale: 'en',
    statusText: 'Unconfirmed',
    cancelledText: 'Cancelled',
    message: 'The workflow was interrupted on its original execution target. Saved node results are retained. Review the original run and check which external actions may have taken effect before deciding what to do next.',
  },
  {
    locale: 'zh-CN',
    statusText: '结果待核对',
    cancelledText: '已取消',
    message: '原运行目标上的工作流已中断。已保存的节点结果会保留。请核对原运行和可能已生效的外部操作，再决定下一步。',
  },
])('explains a confirmed workflow interruption in $locale without changing the run outcome', async ({ locale, statusText, cancelledText, message }) => {
  await i18n.changeLanguage(locale)
  const run = {
    ...fixtures.AutomationRun.valid[0].value,
    status: 'unknown' as const,
    errorCode: 'RUNTIME_WORKFLOW_INTERRUPTED',
    output: 'Original retained run output',
  }
  const transport = { call: vi.fn(), management: vi.fn() }
  const client = new KnowledgeIntegrationClient(
    { ...run.owner, identityGeneration: '1', targetRevision: '1' }, transport
  )
  vi.spyOn(client, 'listRuns').mockResolvedValue({ items: [run], nextCursor: null })
  render(<BusinessSubscriptions client={client} view="inbox" />)
  const detail = within(await screen.findByTestId('automation-run'))
  expect(detail.getByTestId('automation-workflow-interrupted')).toHaveTextContent(message)
  expect(detail.getByText(statusText)).toBeInTheDocument()
  expect(detail.getByText(run.output)).toBeInTheDocument()
  expect(detail.queryByText(cancelledText)).not.toBeInTheDocument()
  expect(transport.call).not.toHaveBeenCalled()
  expect(transport.management).not.toHaveBeenCalled()
  client.dispose()
})

it.each([
  ['unknown', null],
  ['unknown', 'AUTOMATION_MODEL_OUTCOME_UNKNOWN'],
  ['cancelled', 'RUNTIME_WORKFLOW_INTERRUPTED'],
] as const)('does not infer a workflow interruption from %s and %s', async (status, errorCode) => {
  const run = { ...fixtures.AutomationRun.valid[0].value, status, errorCode }
  const client = new KnowledgeIntegrationClient(
    { ...run.owner, identityGeneration: '1', targetRevision: '1' },
    { call: vi.fn(), management: vi.fn() }
  )
  vi.spyOn(client, 'listRuns').mockResolvedValue({ items: [run], nextCursor: null })
  render(<BusinessSubscriptions client={client} view="inbox" />)
  const detail = within(await screen.findByTestId('automation-run'))
  expect(detail.queryByTestId('automation-workflow-interrupted')).not.toBeInTheDocument()
  if (status === 'unknown') expect(detail.getByText('结果待核对')).toBeInTheDocument()
  client.dispose()
})
