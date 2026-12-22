import { beforeEach, describe, expect, test } from 'vitest'
import type { InstalledPlugin } from '@/types/api'
import {
  consumePluginTrial,
  consumePluginTrialInput,
  pluginTrialInput,
  queuePluginReferenceTrial,
  queuePluginTrial,
  queuePluginInstallationConversation,
} from './pluginTrial'

function pluginWithSkill(
  path = '/Users/test/.codex/plugins/cache/wework-local/docs/1/skills/docs/SKILL.md'
) {
  return {
    apiVersion: 'agent.wecode.io/v1',
    kind: 'InstalledPlugin',
    metadata: { namespace: 'OpenAI Bundled', labels: { id: 'docs' } },
    spec: {
      source: {
        type: 'local',
        providerKey: 'codex-local',
        pluginKey: 'documents',
      },
      displayName: 'Documents',
      description: 'Create documents',
      installState: 'installed',
      enabled: true,
      manifest: {},
      components: {
        skills: [{ name: 'documents', path }],
        commands: [
          {
            name: 'Project Memo',
            path: 'project_memo',
            description: 'Draft a project memo',
            logoUrl: 'https://example.com/memo.png',
          },
        ],
        templates: [
          {
            name: 'Project Memo',
            path: 'project_memo',
            description: 'Draft a project memo',
            logoUrl: 'https://example.com/memo.png',
          },
        ],
        agents: [],
        hooks: [],
        mcps: [],
        lsps: [],
        monitors: [],
        bins: [],
      },
      interface: null,
      packageRef: null,
      sourcePayload: {
        pluginName: 'documents',
        marketplaceName: 'OpenAI Bundled',
      },
    },
    status: { state: 'enabled' },
  } satisfies InstalledPlugin
}

test('installation assistance queues a fresh target-bound conversation without a skill mention', () => {
  queuePluginInstallationConversation('Install gitee with credential guidance', 'gitee', {
    deviceId: 'remote',
    workspacePath: 'D:\\work',
  })
  expect(consumePluginTrial()).toEqual({
    input: 'Install gitee with credential guidance',
    pluginName: 'gitee',
    templates: [],
    startFreshChat: true,
    target: { deviceId: 'remote', workspacePath: 'D:\\work' },
  })
  expect(consumePluginTrial()).toBeNull()
})

function pluginWithDefaultPrompt(defaultPrompt: string[] | string): InstalledPlugin {
  return {
    ...pluginWithSkill('/tmp/plugin/skills/report/SKILL.md'),
    spec: {
      ...pluginWithSkill('/tmp/plugin/skills/report/SKILL.md').spec,
      interface: {
        defaultPrompt,
      },
    },
  } as InstalledPlugin
}

describe('plugin trial state', () => {
  beforeEach(() => {
    window.sessionStorage.clear()
  })

  test('builds a local skill mention from the first plugin skill', () => {
    expect(pluginTrialInput(pluginWithSkill())).toBe(
      '[$Documents](plugin://documents@OpenAI Bundled) '
    )
  })

  test('normalizes plugin skill directory paths to SKILL.md file paths', () => {
    expect(pluginTrialInput(pluginWithSkill('/tmp/plugin/skills/report'))).toBe(
      '[$Documents](plugin://documents@OpenAI Bundled) '
    )
  })

  test('uses plugin default prompt and replaces the skill token', () => {
    expect(pluginTrialInput(pluginWithDefaultPrompt(['Use $documents to draft a report.']))).toBe(
      'Use [$Documents](plugin://documents@OpenAI Bundled) to draft a report. '
    )
  })

  test('prefixes the skill mention when default prompt omits the skill token', () => {
    expect(pluginTrialInput(pluginWithDefaultPrompt('Draft a report.'))).toBe(
      '[$Documents](plugin://documents@OpenAI Bundled) Draft a report.'
    )
  })

  test('queues and consumes plugin trial input once', () => {
    expect(queuePluginTrial(pluginWithSkill('/tmp/plugin/skills/report/SKILL.md'))).toBe(true)
    expect(consumePluginTrialInput()).toBe('[$Documents](plugin://documents@OpenAI Bundled) ')
    expect(consumePluginTrialInput()).toBeNull()
  })

  test('starts a new desktop trial on the selected installation target', () => {
    const plugin = pluginWithSkill()
    plugin.spec.source.pluginKey = 'kcoder-windows-computer-use'
    plugin.metadata.namespace = 'kcoder-bundled'
    plugin.spec.sourcePayload.pluginName = 'kcoder-windows-computer-use'
    plugin.spec.sourcePayload.marketplaceName = 'kcoder-bundled'
    const target = { deviceId: 'windows-desktop', workspacePath: 'C:\\test' }
    expect(queuePluginTrial(plugin, target)).toBe(true)
    expect(consumePluginTrial()).toMatchObject({ startFreshChat: true, target })
  })

  test('consumes an old draft once and discards it when a newer draft is queued', () => {
    const legacyKey = 'wework:pending-plugin-trial'
    const legacyDraft = JSON.stringify({ input: 'Old draft' })
    sessionStorage.setItem(legacyKey, legacyDraft)
    expect(consumePluginTrialInput()).toBe('Old draft')
    expect(consumePluginTrialInput()).toBeNull()

    sessionStorage.setItem(legacyKey, legacyDraft)
    queuePluginInstallationConversation('New draft', 'demo')
    expect(consumePluginTrialInput()).toBe('New draft')
    expect(consumePluginTrialInput()).toBeNull()
  })

  test('queues a canonical plugin reference without an installed plugin record', () => {
    expect(
      queuePluginReferenceTrial({
        pluginName: 'sites',
        marketplaceName: 'openai-bundled',
        displayName: 'Sites',
      })
    ).toBe(true)
    expect(consumePluginTrialInput()).toBe('[$Sites](plugin://sites@openai-bundled) ')
  })

  test('queues plugin templates for the trial composer', () => {
    expect(queuePluginTrial(pluginWithSkill('/tmp/plugin/skills/report/SKILL.md'))).toBe(true)
    expect(consumePluginTrial()?.templates).toEqual([
      {
        name: 'Project Memo',
        path: 'project_memo',
        description: 'Draft a project memo',
        logoUrl: 'https://example.com/memo.png',
      },
    ])
  })
})
