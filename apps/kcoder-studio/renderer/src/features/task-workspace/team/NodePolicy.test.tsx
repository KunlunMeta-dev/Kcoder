import { afterEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { taskWorkspaceResources } from '../locales'
import { NodePolicy } from './NodePolicy'
import type { TeamNode } from '@/kcoder/gateway/runtime/teamWork'

afterEach(cleanup)

test('only the exact expert reference is selected, never a live pointer to the new version', async () => {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { taskWorkspace: taskWorkspaceResources.en } } })
  const node = { nodeId: 'n', workId: 'work-a', sourceThreadId: 'agent-a', dependsOn: [] }
  const pin = { id: 'auditor', version: 'v1', definitionSha256: 'a'.repeat(64) }
  const change = vi.fn()
  const view = (current: TeamNode, version = 'v1', native = true) => {
    const agentDefinition = {
      owner: { accountId: 'a', targetId: 'local', workspaceId: null },
      definition: { ...pin, version },
      title: 'Auditor',
      source: 'expert',
    }
    const source = {
      threadId: 'agent-a',
      title: 'Audit',
      workId: 'work-a',
      board: {
        targetLabel: 'Local',
        stale: false,
        task: {
          taskId: 'a',
          threadId: 'agent-a',
          title: 'Audit',
          runtime: 'kcoder' as const,
          workspacePath: '/repo',
          runtimeHandle: { agentDefinition },
        },
      },
    }
    return (
      <I18nextProvider i18n={i18n}>
        <NodePolicy node={current} title="Audit" source={source} native={native} change={change} />
      </I18nextProvider>
    )
  }
  const panel = render(view(node))
  fireEvent.click(screen.getByRole('checkbox', { name: /Auditor version v1/ }))
  expect(change).toHaveBeenLastCalledWith({ ...node, expert: pin })
  panel.rerender(view({ ...node, expert: pin }, 'v2'))
  expect(screen.getByRole('checkbox')).toBeChecked()
  expect(screen.getByText(/original expert changed/)).toBeVisible()
  expect(change).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('checkbox'))
  expect(change).toHaveBeenLastCalledWith(node)
  panel.rerender(view(node, 'v2', false))
  expect(screen.queryByRole('checkbox')).toBeNull()
})
