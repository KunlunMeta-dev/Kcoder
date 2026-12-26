import { expect, it } from 'vitest'
import { chatPreview } from './chatPreview'
it('caps a legacy summary without splitting an emoji or showing a fourth sentence', () => {
  expect(chatPreview('结论：先读原文。再看两个数。最后签字。补充一句。')).toBe(
    '先读原文。再看两个数。最后签字。'
  )
  expect(Array.from(chatPreview('😃'.repeat(90)))).toHaveLength(50)
})
