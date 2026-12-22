import { expect, test } from 'vitest'
import { createInitialChunkName } from './initial-chunks'

test('keeps all static startup dependencies separate, including shared dependencies and cycles', () => {
  const graph: Record<string, string[]> = {
    startup: ['appearance', 'storage'], appearance: ['palette'], storage: ['palette'],
    palette: ['appearance'], main: ['appearance', 'react'], react: [],
  }
  const context = { getModuleInfo: (id: string) => graph[id] ? { importedIds: graph[id] } : null }
  const name = createInitialChunkName('startup')
  for (const id of ['startup', 'appearance', 'storage', 'palette']) expect(name(id, context)).toBeNull()
  for (const id of ['main', 'react']) expect(name(id, context)).toBe('workbench-initial')
})

test('a later build uses its current startup graph instead of retaining the prior classification', () => {
  const graph: Record<string, string[]> = { startup: [], extra: [] }
  const context = { getModuleInfo: (id: string) => ({ importedIds: graph[id] }) }
  const name = createInitialChunkName('startup')
  expect(name('extra', context)).toBe('workbench-initial')
  graph.startup.push('extra')
  expect(name('extra', context)).toBeNull()
})

test('coalesces shared eager dependencies without loading the preview or the workbench during boot', () => {
  const graph: Record<string, string[]> = {
    startup: ['theme'], theme: ['storage'], storage: [],
    preview: ['viewer', 'ui'], viewer: ['format'], format: [],
    main: ['shell', 'ui', 'storage'], shell: [], ui: ['locale', 'theme'], locale: ['ui'],
  }
  const context = { getModuleInfo: (id: string) => graph[id] ? { importedIds: graph[id] } : null }
  const name = createInitialChunkName('startup', ['preview'], 'main')
  name.buildStart()
  for (const id of ['ui', 'locale']) expect(name(id, context)).toBe('shared-initial')
  for (const id of ['main', 'shell']) expect(name(id, context)).toBe('workbench-initial')
  for (const id of ['preview', 'viewer', 'format', 'startup', 'theme', 'storage']) expect(name(id, context)).toBeNull()
  graph.main.push('format')
  name.buildStart()
  expect(name('format', context)).toBe('shared-initial')
  expect(name('viewer', context)).toBeNull()
})

test('an unavailable startup graph fails the build instead of merging its dependencies', () => {
  expect(() => createInitialChunkName('startup')('main', { getModuleInfo: () => null }))
    .toThrow('Missing startup module')
})

test('a build shares its traversal and the next build rechecks document dependencies', () => {
  const graph: Record<string, string[]> = { startup: ['shared'], preview: ['shared'], shared: [], extra: [] }
  let reads = 0
  const context = { getModuleInfo(id: string) { reads++; return { importedIds: graph[id] } } }
  const name = createInitialChunkName('startup', ['preview'])
  name.buildStart()
  expect(name('shared', context)).toBeNull()
  expect(name('extra', context)).toBe('workbench-initial')
  expect(reads).toBe(3)
  graph.preview.push('extra')
  name.buildStart()
  expect(name('extra', context)).toBeNull()
  expect(reads).toBe(7)
})
