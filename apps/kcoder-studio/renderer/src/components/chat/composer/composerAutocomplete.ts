import type { ComponentType } from 'react'
import type { LocalDeviceApp, LocalDeviceSkill } from '@/types/api'

export type ComposerTriggerKind = 'mention' | 'skill' | 'slash'

export interface ComposerTextTrigger {
  kind: ComposerTriggerKind
  start: number
  query: string
}

export interface SlashCommand {
  id: string
  title: string
  description?: string
  metaLabel?: string
  group?: string
  searchAliases?: string[]
  aliases?: string[]
  requiresEmptyComposer?: boolean
  Icon: ComponentType<{ className?: string }>
  enabled?: boolean
  testId: string
  skill?: LocalDeviceSkill
  app?: LocalDeviceApp
  onSelect?: () => void
  acceptsArguments?: boolean
  matchesArguments?: (args: string) => boolean
  usage?: string
  insertOnSelect?: boolean
  prompt?: (args: string) => string
  run?: (args: string, isCurrent?: () => boolean) => string | void | Promise<string | void>
  requiresArguments?: boolean
}

export class SlashCommandInputError extends Error {}

export type ComposerSlashSubmit = (value: string) => boolean

export interface ComposerSlashInput {
  name: string
  args: string
}

const SLASH_ONLY_PATTERN = /^\s*\/[^/\r\n]*\s*$/

export function findStandaloneTrigger(
  value: string,
  cursor: number,
  trigger: '@' | '$' | '/',
  kind: ComposerTriggerKind,
  allowWhitespaceInQuery?: (query: string) => boolean
): ComposerTextTrigger | null {
  const beforeCursor = value.slice(0, cursor)
  const triggerIndex = beforeCursor.lastIndexOf(trigger)
  if (triggerIndex < 0) return null

  const previousChar = triggerIndex > 0 ? value[triggerIndex - 1] : ''
  if (triggerIndex > 0 && !/\s/.test(previousChar)) {
    // Allow a mention directly after Chinese prose, but keep the standalone
    // rule for email addresses, URLs, skill references and slash commands.
    if (trigger !== '@') return null
    const prefix = beforeCursor.slice(0, triggerIndex)
    if (!/[\p{Script=Han}，。！？；：、（【“”‘’）】]$/u.test(prefix) || /:\/\/\S*$/u.test(prefix))
      return null
  }

  const query = value.slice(triggerIndex + 1, cursor)
  if (/\s/.test(query) && !allowWhitespaceInQuery?.(query)) return null
  if (trigger === '/' && query.includes('/')) return null

  return { kind, start: triggerIndex, query }
}

export function chooseNearestTrigger(
  triggers: Array<ComposerTextTrigger | null>
): ComposerTextTrigger | null {
  return (
    triggers
      .filter((trigger): trigger is ComposerTextTrigger => trigger !== null)
      .sort((left, right) => right.start - left.start)[0] ?? null
  )
}

/**
 * Parses localized `@project-space:keyword` / `@project-space keyword` scope syntax. Returns
 * the keyword after the separator when the query starts with one of the given
 * scope labels followed by a half-width/full-width colon or whitespace,
 * otherwise null. Labels are matched longest-first so labels containing
 * spaces (e.g. "project space") win over shorter prefixes.
 */
export function parseCloudProjectScopeQuery(query: string, scopeLabels: string[]): string | null {
  const labels = scopeLabels
    .map(label => label.trim().toLowerCase())
    .filter(Boolean)
    .sort((left, right) => right.length - left.length)
  const normalizedQuery = query.toLowerCase()
  for (const label of labels) {
    if (!normalizedQuery.startsWith(label)) continue
    const rest = query.slice(label.length)
    const separatorMatch = rest.match(/^[:：]|\s+/)
    if (!separatorMatch) return null
    return rest.slice(separatorMatch[0].length)
  }
  return null
}

export function hasDraftTextForSlashCommands(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.length > 0 && !SLASH_ONLY_PATTERN.test(value)
}

export function parseComposerSlashInput(value: string): ComposerSlashInput | null {
  const trimmed = value.trim()
  if (!trimmed.startsWith('/')) return null
  const separator = trimmed.search(/\s/)
  const name = separator < 0 ? trimmed : trimmed.slice(0, separator)
  // Absolute paths such as `/data/project` are not slash commands.
  if (/[\\/]/.test(name.slice(1))) return null
  return {
    name: name.toLowerCase(),
    args: separator < 0 ? '' : trimmed.slice(separator).trim(),
  }
}

export function filterSlashCommands(
  commands: SlashCommand[],
  query: string,
  hasDraftText: boolean
): SlashCommand[] {
  const draftCompatibleCommands = hasDraftText
    ? commands.filter(command => !command.requiresEmptyComposer)
    : commands
  const normalizedQuery = query.trim().toLowerCase()
  if (!normalizedQuery) return draftCompatibleCommands

  const groupOrder = new Map<string | null, number>()
  draftCompatibleCommands.forEach(command => {
    const group = command.group ?? null
    if (!groupOrder.has(group)) groupOrder.set(group, groupOrder.size)
  })

  return draftCompatibleCommands
    .map(command => ({ command, score: scoreSlashCommand(command, normalizedQuery) }))
    .filter(item => item.score > 0)
    .sort((left, right) => {
      const leftGroupOrder = groupOrder.get(left.command.group ?? null) ?? Number.MAX_SAFE_INTEGER
      const rightGroupOrder = groupOrder.get(right.command.group ?? null) ?? Number.MAX_SAFE_INTEGER
      if (leftGroupOrder !== rightGroupOrder) return leftGroupOrder - rightGroupOrder
      if (left.score !== right.score) return right.score - left.score
      return left.command.title.localeCompare(right.command.title)
    })
    .map(item => item.command)
}

export function groupedSlashCommands(commands: SlashCommand[]) {
  const groups: Array<{ label: string | null; commands: SlashCommand[] }> = []
  commands.forEach(command => {
    const label = command.group ?? null
    const current = groups.at(-1)
    if (current && current.label === label) {
      current.commands.push(command)
      return
    }
    groups.push({ label, commands: [command] })
  })
  return groups
}

function scoreSlashCommand(command: SlashCommand, query: string): number {
  const aliases = command.searchAliases ?? []
  return Math.max(
    scoreText(command.title, query),
    scoreText(command.id, query),
    ...(command.aliases ?? []).map(alias => scoreText(alias, query)),
    ...aliases.map(alias => scoreText(alias, query))
  )
}

function scoreText(value: string, query: string): number {
  const text = value.toLowerCase()
  if (text === query) return 100
  if (text.startsWith(query)) return 80
  if (text.split(/[-_\s]+/).some(part => part.startsWith(query))) return 65
  if (text.includes(query)) return 45
  return 0
}
