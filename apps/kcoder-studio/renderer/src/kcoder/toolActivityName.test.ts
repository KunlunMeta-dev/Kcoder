import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from 'vitest'
import { toolActivityName } from '../../../shared/toolActivityName'

test('activity labels cover every provider alias, preserving already canonical names', () => {
  const source = readFileSync(resolve(process.cwd(), '../../../crates/kcoder_types/src/model_tool_names.rs'), 'utf8')
  const table = source.split('const NAMES:')[1].split('];')[0]
  const aliases = Array.from(table.matchAll(/\("([^"]+)", "([^"]+)"\)/g))
  expect(aliases.length).toBeGreaterThan(0)
  for (const [, internal, model] of aliases) {
    expect(toolActivityName(internal)).toBe(internal === 'explore_agent' ? 'Agent · explore' : model)
    expect(toolActivityName(model)).toBe(model)
  }
})

test('activity names keep external and unknown identifiers intact', () => {
  for (const name of ['mcp__docs__read', 'vendor.tool_execute', 'My_Tool', 'REPL', 'TodoWrite', 'PowerShell']) {
    expect(toolActivityName(name, { agent_type: 'review' })).toBe(name)
  }
  expect(toolActivityName('web_search')).toBe('WebSearch')
  expect(toolActivityName('web_fetch')).toBe('WebFetch')
})

test('activity names include only known roles without exposing instructions or replacing the call ID', () => {
  expect(toolActivityName('spawn_agent', { agent_type: 'general' })).toBe('Agent · general-purpose')
  expect(toolActivityName('explore_agent', { agent_type: 'review' })).toBe('Agent · explore')
  for (const role of ['general-purpose', 'plan', 'review', 'verifier', 'explore']) {
    expect(toolActivityName('Agent', { subagent_type: role })).toBe(`Agent · ${role}`)
    expect(toolActivityName('spawn_agent', { agent_type: role.toUpperCase() })).toBe(`Agent · ${role}`)
  }
  expect(toolActivityName('spawn_agent', { agent_type: 'private role', message: 'private prompt' })).toBe('Agent')
})
