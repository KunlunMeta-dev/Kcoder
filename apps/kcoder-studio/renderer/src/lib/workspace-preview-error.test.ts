import { expect, test } from 'vitest'
import { workspacePreviewError } from './workspace-preview-error'

test.each(['系统找不到指定的文件。 (os error 2)', '系统找不到指定的路径。 (os error 3)',
  'No such file or directory (os error 2)', 'ENOENT: file'])('missing path: %s', message => {
  expect(workspacePreviewError(new Error(message))).toMatch(/文件不存在|file was not found/i)
})

test('connection failures never confirm absence and access errors remain distinct', () => {
  const unavailable = workspacePreviewError(Object.assign(new Error('ENOENT: transport'), { reason: 'connection' }))
  expect(unavailable).toMatch(/暂时无法确认|cannot connect/i)
  expect(workspacePreviewError(new Error('无法连接 KCoder app-server'))).toBe(unavailable)
  expect(workspacePreviewError(new Error('拒绝访问。 (os error 5)'))).toMatch(/没有权限|access denied/i)
})
