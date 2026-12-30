import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, expect, test, vi } from 'vitest'
import { reserveMember } from '@/kcoder/gateway/runtime/teamWorkspaceMembers'
import { taskWorkspaceResources } from '../locales'
import { DraftMergePreview } from './DraftMergePreview'
import type { DraftPlan } from './draftMerge'

afterEach(cleanup)
const first = reserveMember('one', '准备文档')
const second = reserveMember('two', '核对结果')
const base = { title: '计划', nodes: [first, second] }

async function mount(mine: DraftPlan, latest: DraftPlan) {
  const i18n = createInstance()
  await i18n.init({
    lng: 'zh-CN',
    resources: { 'zh-CN': { taskWorkspace: taskWorkspaceResources['zh-CN'] } },
  })
  const onApply = vi.fn()
  render(
    <I18nextProvider i18n={i18n}>
      <DraftMergePreview
        base={base}
        mine={mine}
        latest={{
          ...latest,
          graphId: 'one',
          graphRevision: 7,
          workId: 'team-project-one',
          threadId: 'thread',
          state: 'draft',
          attempts: [],
        }}
        label={row => row.title!}
        onApply={onApply}
      />
    </I18nextProvider>
  )
  return onApply
}

test('Q35 Chinese choices identify their values and selecting the latest value still requires explicit adoption', async () => {
  const onApply = await mount({ ...base, title: '我的计划' }, { ...base, title: '新计划' })
  const latest = screen.getByRole('button', { name: '采用最新版' })
  const accept = screen.getByRole('button', { name: '采用合并草稿' })
  expect(latest).toHaveAccessibleDescription('新计划')
  expect(screen.getByRole('button', { name: '保留我的修改' })).toHaveAccessibleDescription(
    '我的计划'
  )
  expect(accept).toBeDisabled()
  fireEvent.click(latest)
  expect(latest).toHaveAttribute('aria-pressed', 'true')
  expect(onApply).not.toHaveBeenCalled()
  fireEvent.click(accept)
  expect(onApply).toHaveBeenCalledWith({ ...base, title: '新计划' })
})

test('Q35 an invalid merge explains a cycle without enabling adoption', async () => {
  const onApply = await mount(
    { ...base, nodes: [{ ...first, dependsOn: ['two'] }, second] },
    { ...base, nodes: [first, { ...second, dependsOn: ['one'] }] }
  )
  expect(screen.getByRole('alert')).toHaveTextContent('循环依赖')
  expect(screen.getByRole('button', { name: '采用合并草稿' })).toBeDisabled()
  expect(onApply).not.toHaveBeenCalled()
})
