import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import i18n from '@/i18n'
import { knowledgeApi } from '@/kcoder/knowledgeApi'
import { WikiDirectoryImport } from './WikiDirectoryImport'

vi.mock('@/features/workbench/useWorkbench', () => ({
  useWorkbench: () => ({ state: { devices: [{ device_id: 'target' }] } }),
}))
vi.mock('@/components/projects/DeviceFolderPicker', () => ({
  DeviceFolderPicker: ({ onConfirm }: { onConfirm: (item: { path: string }) => void }) => (
    <button onClick={() => onConfirm({ path: '/fixture' })}>Preview</button>
  ),
}))
vi.mock('@/kcoder/knowledgeApi', () => ({
  knowledgeApi: {
    fileCapabilities: vi.fn(async () => ({ supported: false })),
    previewDirectory: vi.fn(async () => ({ items: [{ title: 'guide.md', size: 24, available: true }] })),
    stageDirectory: vi.fn(async () => ({ items: [
      { title: 'guide.md', attachmentPath: '/fixture/guide.md', idempotencyKey: 'guide' },
    ] })),
    importStaged: vi.fn(async () => ({ sourceId: 'guide', revisionId: 'one' })),
    discardStaged: vi.fn(async () => {}),
    startJobAfterImport: vi.fn(async () => true),
  },
}))

afterEach(async () => {
  vi.clearAllMocks()
  await i18n.changeLanguage('zh-CN')
})

test.each([
  ['zh-CN', false, '导入 1 份资料'],
  ['zh-CN', true, '导入并整理 1 份资料'],
  ['en', false, 'Import 1 file'],
  ['en', true, 'Import and organize 1 file'],
] as const)('directory confirmation reflects the submitted intent (%s, organize %s)', async (locale, organize, label) => {
  await i18n.changeLanguage(locale)
  render(<WikiDirectoryImport serverId="target" libraryId="library" organizeOnImport={organize}
    evidenceImportSupported isCurrent={() => true} onChanged={vi.fn()} onClose={vi.fn()} />)
  fireEvent.click(screen.getByText('Preview'))
  const confirm = await screen.findByTestId('wiki-directory-confirm')
  expect(confirm).toHaveAccessibleName(label)
  fireEvent.click(confirm)
  await waitFor(() => expect(knowledgeApi.importStaged).toHaveBeenCalledTimes(1))
  await waitFor(() => expect(confirm).toBeEnabled())
  expect(knowledgeApi.startJobAfterImport).toHaveBeenCalledTimes(organize ? 1 : 0)
})
