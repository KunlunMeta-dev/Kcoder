import { test, expect } from 'vitest'
import { jsonWriteWarning } from './jsonWriteWarning'
test('separates JSON duplicate keys, nested objects and syntax errors', () => {
  expect(jsonWriteWarning('[{"qty":1},{"qty":2}]')).toBeUndefined()
  expect(jsonWriteWarning('{"qty":{"qty":1}}')).toBeUndefined()
  expect(jsonWriteWarning('{"qty":1,\n"qty":3}')).toEqual({ key: 'qty', first: 1, line: 2 })
  expect(jsonWriteWarning('{"qty":abc}')).toBe('invalid')
})
