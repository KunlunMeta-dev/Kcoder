import { expect, test } from 'vitest'
import { directoryRun, type DirectoryRow } from './projectDirectory'

const address = { threadId: 'thread-1', workId: 'team-project-1' }
const run = { graphId: 'plan', graphRevision: 3, runId: 'run-1', state: 'paused', canStop: true }
const overview = {
  ...address,
  run,
  mode: 'workspace',
  completed: 1,
  total: 2,
  active: false,
  running: 0,
  attention: 1,
}
const project = {
  ...address,
  overview,
  title: 'Demo',
  deviceId: 'host',
  workspacePath: '/workspace',
}
const read = (row: DirectoryRow) => directoryRun(row, project.deviceId, project.workspacePath)

test.each(['running', 'paused', 'unknown', 'stopping'])(
  'verified %s runs retain the hosted stop identity',
  state => {
    const observed = { ...run, state }
    expect(read({ ...project, overview: { ...overview, run: observed } })).toBe(observed)
  }
)

test('an unavailable or cross-owner observation cannot authorize a stop from the directory', () => {
  for (const patch of [
    { archived: true },
    { archiveUnknown: true },
    { progressStale: true },
    { retained: true },
    { threadId: 'other' },
    { workId: 'team-project-other' },
    { deviceId: 'different' },
    { workspacePath: '/other' },
    { overview: { ...overview, mode: 'report' } },
    { overview: { ...overview, run: null } },
  ])
    expect(read({ ...project, ...patch })).toBeUndefined()
  for (const patch of [
    { graphRevision: 0 },
    { graphRevision: 1.5 },
    { graphId: 'another/plan' },
    { runId: '' },
    { state: 'stopped' },
  ])
    expect(
      read({ ...project, overview: { ...overview, run: { ...run, ...patch } } })
    ).toBeUndefined()
})
