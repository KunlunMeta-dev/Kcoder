import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, test } from 'vitest'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import type { TeamGraph } from '@/kcoder/gateway/runtime/teamWork'
import type { ProjectTurn } from '@/kcoder/gateway/runtime/teamProjectExecution'
import { reserveMember } from '@/kcoder/gateway/runtime/teamWorkspaceMembers'
import { taskWorkspaceResources } from '../locales'
import {
  CoordinationAdvice,
  CoordinationControls,
  CoordinationSession,
  DraftCoordination,
} from './ProjectCoordination'
import { useCoordination } from './useCoordination'

afterEach(cleanup)

const graph: TeamGraph = {
  title: 'Ship billing',
  threadId: 'root',
  workId: 'team-project-test',
  graphId: 'graph',
  graphRevision: 4,
  state: 'paused',
  nodes: [
    reserveMember('api', 'Billing API'),
    reserveMember('test', 'Integration tests', ['api']),
    reserveMember('independent', 'Review copy'),
  ],
  attempts: [
    { nodeId: 'api', attemptId: 'first', generation: 1, state: 'superseded' },
    { nodeId: 'api', attemptId: 'second', generation: 2, state: 'verified' },
  ],
}

function Preview({ execution }: { execution?: ProjectTurn }) {
  const session = useCoordination()
  return (
    <>
      <CoordinationControls session={session} />
      <CoordinationAdvice graph={graph} execution={execution} />
    </>
  )
}

function EditablePlan() {
  const [nodes, change] = useState(graph.nodes)
  return (
    <DraftCoordination
      session={useCoordination()}
      title={graph.title}
      nodes={nodes}
      label={n => n.title!}
      change={change}
      allowPriority
      valid
      disabled={false}
    />
  )
}

test('Q52 switching languages keeps a declined priority suggestion declined', async () => {
  const i18n = createInstance()
  await i18n.init({
    lng: 'en',
    resources: {
      en: { taskWorkspace: taskWorkspaceResources.en },
      'zh-CN': { taskWorkspace: taskWorkspaceResources['zh-CN'] },
    },
  })
  render(
    <I18nextProvider i18n={i18n}>
      <EditablePlan />
    </I18nextProvider>
  )
  fireEvent.click(screen.getByRole('button', { name: 'Suggest a priority change' }))
  fireEvent.click(screen.getByRole('button', { name: 'Keep manual plan' }))
  await act(() => i18n.changeLanguage('zh-CN').then(() => undefined))
  expect(screen.getByRole('button', { name: '仅建议' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: '建议调整优先级' })).toBeNull()
})

async function show(execution?: ProjectTurn) {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { taskWorkspace: taskWorkspaceResources.en } } })
  render(
    <I18nextProvider i18n={i18n}>
      <CoordinationSession>
        <Preview execution={execution} />
      </CoordinationSession>
    </I18nextProvider>
  )
  const advice = screen.getByTestId('team-handoff-advice')
  fireEvent.click(advice.querySelector('summary')!)
  return { advice, checklist: screen.getByTestId('team-acceptance-checklist') }
}

test('Q51 handoff identifies the selected file, original exit and blocked dependent', async () => {
  const { advice, checklist } = await show({
    state: 'paused',
    canStart: true,
    hosted: true,
    scheduled: false,
    members: [
      {
        nodeId: 'api',
        state: 'completed',
        turnId: 'original',
        address: { deviceId: 'local', workspacePath: '/test', taskId: 'task', threadId: 'api' },
        verification: {
          file: 'billing/schema.json',
          command: 'check --internal',
          exitCode: 7,
          status: 'command_failed',
        },
      },
      { nodeId: 'test', state: 'blocked' },
      { nodeId: 'independent', state: 'ready' },
    ],
  })
  expect(checklist).toHaveTextContent('Billing API')
  expect(checklist).toHaveTextContent('billing/schema.json')
  expect(checklist).toHaveTextContent('exit code 7')
  expect(checklist).not.toHaveTextContent('check --internal')
  expect(advice).toHaveTextContent(/on hold.*Integration tests/)
  expect(advice).toHaveTextContent(/independent tasks.*Review copy/)
  expect(checklist).toHaveTextContent(/publishing separately/)
})

test('Q52 report advice names only the current generation and disappears in manual mode', async () => {
  const { advice, checklist } = await show()
  expect(advice).toHaveTextContent(/For Integration tests.*Billing API/)
  expect(checklist).toHaveTextContent('Billing API, attempt 2')
  expect(checklist).not.toHaveTextContent('attempt 1')
  fireEvent.click(screen.getByRole('button', { name: 'Off' }))
  expect(screen.queryByTestId('team-handoff-advice')).toBeNull()
})
