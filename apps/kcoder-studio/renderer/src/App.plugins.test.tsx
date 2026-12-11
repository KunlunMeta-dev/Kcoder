import { installTestTransport, clearTestTransports } from '@/test/runtime-transport'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { WorkbenchContextValue } from '@/features/workbench/WorkbenchProvider'
import {
  RuntimeTaskLifecycleProvider,
  RuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'
import { updateAppPreferences } from '@/host/appPreferences'
import type { InstalledPlugin, LocalDeviceSkill } from '@/types/api'
import './i18n'
import App from './App'

const localCodexPluginMocks = vi.hoisted(() => ({
  listInstalledPlugins: vi.fn(),
  listSkills: vi.fn(),
}))

const localPathMocks = vi.hoisted(() => ({
  exists: vi.fn(),
}))

const pluginRouteLoad = vi.hoisted(() => ({
  pending: null as Promise<void> | null,
  started: vi.fn(),
}))

vi.mock('@/pages/PluginsPage', async importOriginal => {
  pluginRouteLoad.started()
  await pluginRouteLoad.pending
  return importOriginal<typeof import('@/pages/PluginsPage')>()
})

vi.mock('@/lib/local-terminal', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/local-terminal')>()
  return {
    ...actual,
    localPathExists: localPathMocks.exists,
  }
})

vi.mock('@/host/localExecutor', () => ({
  ensureLocalExecutorStarted: vi
    .fn()
    .mockResolvedValue({ running: true, ready: true, deviceId: 'local-device' }),
  requestLocalExecutor: vi.fn().mockResolvedValue({}),
  subscribeLocalExecutorEvents: vi.fn().mockResolvedValue(vi.fn()),
  connectLocalExecutorToBackend: vi
    .fn()
    .mockResolvedValue({ running: true, ready: true, deviceId: 'local-device' }),
  disconnectLocalExecutorFromBackend: vi
    .fn()
    .mockResolvedValue({ running: true, ready: true, deviceId: 'local-device' }),
}))

vi.mock('@/features/local-runtime/LocalRuntimeInitializer', () => ({
  LocalRuntimeInitializer: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('@/features/local-runtime/CodexHomeInitializer', () => ({
  CodexHomeInitializer: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('@/api/local/codexPlugins', async importOriginal => {
  const actual = await importOriginal<typeof import('@/api/local/codexPlugins')>()
  return {
    ...actual,
    createLocalCodexPluginApi: () => ({
      ...actual.createLocalCodexPluginApi(),
      codexHomeMigrationStatus: vi.fn().mockResolvedValue({
        weworkCodexHome: '/Users/test/.wegent-executor/codex',
        nativeCodexHome: '/Users/test/.codex',
        weworkCodexHomeExists: true,
        nativeCodexHomeExists: true,
        shouldPromptMigration: false,
      }),
      listInstalledPlugins: localCodexPluginMocks.listInstalledPlugins,
      listSkills: localCodexPluginMocks.listSkills,
    }),
  }
})

const mockViewport = vi.hoisted(() => ({
  isMobile: false,
}))

const workbenchValue: WorkbenchContextValue = {
  services: {},
  state: {
    user: { id: 1, user_name: 'alice', email: 'alice@example.com' },
    defaultTeam: null,
    projects: [{ id: 1, name: 'github_wegent', tasks: [] }],
    devices: [],
    runtimeWork: null,
    currentProject: null,
    currentRuntimeTask: null,
    standaloneDeviceId: null,
    input: '',
    isBootstrapping: false,
    isSending: false,
    error: null,
  },
  isStartupReady: true,
  messages: [],
  queuedMessages: [],
  guidanceMessages: [],
  codeCommentContexts: [],
  workspaceFileApi: {
    listWorkspaceEntries: vi.fn().mockResolvedValue({ path: '/', entries: [] }),
    readWorkspaceTextFile: vi.fn(),
  },
  isAwaitingAssistantStart: false,
  isRuntimeTranscriptLoading: false,
  runtimeTranscriptHasMoreBefore: false,
  isRuntimeTranscriptLoadingMore: false,
  upgradingDevices: {},
  projectExecutionMode: 'current_workspace',
  setProjectExecutionMode: vi.fn(),
  projectWorktreeBranch: null,
  setProjectWorktreeBranch: vi.fn(),
  projectChat: {
    models: [],
    skills: [],
    selectedModel: null,
    selectedModelOptions: {},
    selectedSkills: [],
    attachments: [],
    uploadingFiles: new Map(),
    errors: new Map(),
    isOptionsLocked: false,
    isAttachmentReadyToSend: true,
    setSelectedModel: vi.fn(),
    setSelectedModelOption: vi.fn(),
    setSelectedSkills: vi.fn(),
    toggleSkill: vi.fn(),
    handleFileSelect: vi.fn(),
    addExistingAttachment: vi.fn(),
    removeAttachment: vi.fn(),
    resetAttachments: vi.fn(),
    listLocalSkills: vi.fn().mockResolvedValue([]),
  },
  selectProject: vi.fn(),
  selectProjectWorkspace: vi.fn(),
  selectStandaloneDevice: vi.fn(),
  openStandaloneWorkspace: vi.fn(),
  startNewChat: vi.fn(),
  startNewSkillChat: vi.fn(),
  startStandaloneChat: vi.fn(),
  startNewProjectChat: vi.fn(),
  openRuntimeTask: vi.fn(),
  getRuntimeGoal: vi.fn().mockResolvedValue({ accepted: true, goal: null }),
  loadRuntimeTranscriptForPane: vi.fn().mockResolvedValue({ messages: [], running: false }),
  subscribeRuntimeTaskStream: vi.fn(() => () => undefined),
  searchRuntimeWork: vi.fn(),
  loadOlderRuntimeTranscript: vi.fn(),
  renameRuntimeTask: vi.fn(),
  archiveRuntimeTask: vi.fn(),
  archiveProjectConversations: vi.fn(),
  archiveProjectsConversations: vi.fn(),
  archiveChatConversations: vi.fn(),
  forkCurrentRuntimeTask: vi.fn(),
  markRuntimeTaskStarted: vi.fn(),
  markRuntimeTaskSettled: vi.fn(),
  listImPrivateSessions: vi.fn(),
  bindRuntimeTaskToImSessions: vi.fn(),
  getImNotificationSettings: vi.fn(),
  updateGlobalImNotification: vi.fn(),
  subscribeRuntimeTaskNotifications: vi.fn(),
  unsubscribeRuntimeTaskNotifications: vi.fn(),
  rememberExecutionDevice: vi.fn(),
  refreshWorkLists: vi.fn(),
  refreshDevices: vi.fn(),
  getRemoteDeviceStartupCommand: vi.fn(),
  upgradeDevice: vi.fn(),
  createProject: vi.fn(),
  createGitWorkspaceProject: vi.fn(),
  prepareDeviceWorkspace: vi.fn(),
  deleteDeviceWorkspace: vi.fn(),
  listGitRepositories: vi.fn(),
  listGitBranches: vi.fn(),
  updateProjectName: vi.fn(),
  removeProject: vi.fn(),
  getDeviceHomeDirectory: vi.fn(),
  getProjectWorkspaceRoot: vi.fn(),
  listDeviceDirectories: vi.fn(),
  createDeviceDirectory: vi.fn(),
  loadEnvironmentInfo: vi.fn(),
  loadEnvironmentDiff: vi.fn(),
  commitEnvironmentChanges: vi.fn(),
  commitAndPushEnvironmentChanges: vi.fn(),
  pushEnvironmentChanges: vi.fn(),
  listEnvironmentBranches: vi.fn(),
  checkoutEnvironmentBranch: vi.fn(),
  createEnvironmentBranch: vi.fn(),
  setInput: vi.fn(),
  addCodeCommentContext: vi.fn(),
  removeCodeCommentContext: vi.fn(),
  clearCodeCommentContexts: vi.fn(),
  sendCurrentInput: vi.fn(),
  retryFailedMessage: vi.fn(),
  pauseCurrentResponse: vi.fn(),
  isResponseStreaming: false,
  cancelQueuedMessage: vi.fn(),
  sendQueuedAsGuidance: vi.fn(),
  editQueuedMessage: vi.fn(),
  cancelGuidanceMessage: vi.fn(),
  loadTurnFileChangesDiff: vi.fn(),
  revertTurnFileChanges: vi.fn(),
}

function createSkillZipFile(name: string, rootSkillMd = false): File {
  const encoder = new TextEncoder()
  const fileName = rootSkillMd ? 'SKILL.md' : `${name}/SKILL.md`
  const fileNameBytes = encoder.encode(fileName)
  const contentBytes = encoder.encode(
    [
      '---',
      `name: ${name}`,
      'description: Uploaded helper',
      'version: 1.0.0',
      'author: Alice',
      'tags: [personal, upload]',
      '---',
      '',
      'Use this skill carefully.',
    ].join('\n')
  )
  const localHeader = new Uint8Array(30 + fileNameBytes.length)
  const localView = new DataView(localHeader.buffer)
  localView.setUint32(0, 0x04034b50, true)
  localView.setUint16(4, 20, true)
  localView.setUint16(8, 0, true)
  localView.setUint32(18, contentBytes.length, true)
  localView.setUint32(22, contentBytes.length, true)
  localView.setUint16(26, fileNameBytes.length, true)
  localHeader.set(fileNameBytes, 30)

  const centralHeader = new Uint8Array(46 + fileNameBytes.length)
  const centralView = new DataView(centralHeader.buffer)
  centralView.setUint32(0, 0x02014b50, true)
  centralView.setUint16(4, 20, true)
  centralView.setUint16(6, 20, true)
  centralView.setUint16(10, 0, true)
  centralView.setUint32(20, contentBytes.length, true)
  centralView.setUint32(24, contentBytes.length, true)
  centralView.setUint16(28, fileNameBytes.length, true)
  centralHeader.set(fileNameBytes, 46)

  const centralDirectoryOffset = localHeader.length + contentBytes.length
  const endHeader = new Uint8Array(22)
  const endView = new DataView(endHeader.buffer)
  endView.setUint32(0, 0x06054b50, true)
  endView.setUint16(8, 1, true)
  endView.setUint16(10, 1, true)
  endView.setUint32(12, centralHeader.length, true)
  endView.setUint32(16, centralDirectoryOffset, true)

  return new File([localHeader, contentBytes, centralHeader, endHeader], `${name}.zip`, {
    type: 'application/zip',
  })
}

function installedCodexSitesPlugin(): InstalledPlugin {
  return {
    apiVersion: 'agent.wecode.io/v1',
    kind: 'InstalledPlugin',
    metadata: {
      name: 'sites',
      namespace: 'openai-bundled',
      labels: { id: 'sites' },
    },
    spec: {
      source: {
        type: 'marketplace',
        providerKey: 'openai-bundled',
        pluginKey: 'sites',
      },
      displayName: 'Sites',
      description: 'Build and deploy websites with Sites',
      version: '0.1.27',
      installState: 'installed',
      enabled: true,
      componentStates: {},
      manifest: { name: 'sites' },
      components: {
        skills: [],
        commands: [],
        templates: [],
        apps: [],
        agents: [],
        mcps: [],
        hooks: [],
        lsps: [],
        monitors: [],
        bins: [],
      },
      interface: null,
      packageRef: null,
      sourcePayload: {
        pluginName: 'sites',
        marketplaceName: 'openai-bundled',
      },
    },
    status: { state: 'enabled' },
  }
}

vi.mock('@/features/auth/AuthProvider', () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('@/features/auth/useAuth', () => ({
  useAuth: () => ({
    user: { id: 1, user_name: 'alice', email: 'alice@example.com' },
    isLoading: false,
    logout: vi.fn(),
  }),
}))

vi.mock('@/features/workbench/WorkbenchProvider', () => ({
  WorkbenchProvider: ({
    children,
    onStartupReadyChange,
  }: {
    children: React.ReactNode
    onStartupReadyChange?: (ready: boolean) => void
  }) => {
    queueMicrotask(() => onStartupReadyChange?.(true))
    return <>{children}</>
  },
}))

vi.mock('@/features/workbench/useWorkbench', async importOriginal => ({
  ...await importOriginal<typeof import('@/features/workbench/useWorkbench')>(),
  useWorkbench: () => workbenchValue,
  useWorkbenchPaneContext: () => workbenchValue,
}))

vi.mock('@/hooks/useIsMobile', () => ({
  useIsMobile: () => mockViewport.isMobile,
}))

function renderApp() {
  const lifecycleStore = new RuntimeTaskLifecycleStore('app-plugins-test')
  const app = () => (
    <RuntimeTaskLifecycleProvider store={lifecycleStore}>
      <App />
    </RuntimeTaskLifecycleProvider>
  )
  const view = render(app())
  return { ...view, refresh: () => view.rerender(app()) }
}

function setSidebarChats(...taskIds: string[]) {
  const workspacePath = '/Users/alice/Documents/Codex/plugin-sidebar'
  const deviceId = 'local-device'
  workbenchValue.state.runtimeWork = {
    projects: [],
    chats: [{
      deviceId,
      deviceName: 'Local Mac',
      deviceStatus: 'online',
      available: true,
      workspacePath,
      workspaceKind: 'chat',
      tasks: taskIds.map(taskId => ({
        taskId,
        workspacePath,
        workspaceKind: 'chat',
        title: taskId,
        runtime: 'kcoder',
      })),
    }],
    totalTasks: taskIds.length,
  }
  return { deviceId, workspacePath }
}

function mockSystemSkillsFetch() {
  const skillsResponse = {
    total: 1,
    page: 1,
    pageSize: 20,
    items: [
      {
        id: '@weibo/wehot',
        providerKey: 'weibo',
        providerName: 'Weibo Skill Market',
        name: 'wehot',
        displayName: 'wehot',
        description: 'Weibo hot search skill',
        iconUrl: null,
        tags: ['system'],
        version: '1.0.0',
        author: 'Weibo',
        category: 'system',
        capabilities: [],
        detailUrl: null,
        installState: 'not_installed',
        enabled: false,
        requiresPermission: false,
        permissionUrl: null,
        updatedAt: null,
      },
    ],
    providerErrors: [],
  }
  const installedSkillsResponse = {
    items: [
      {
        apiVersion: 'agent.wecode.io/v1',
        kind: 'InstalledSkill',
        metadata: {
          name: 'weibo-wehot',
          namespace: 'default',
          labels: { id: '42' },
        },
        spec: {
          source: {
            type: 'system',
            providerKey: 'weibo',
            skillKey: 'wehot',
            catalogItemId: '@weibo/wehot',
          },
          skillRef: null,
          displayName: 'wehot',
          description: 'Weibo hot search skill',
          version: '1.0.0',
          installState: 'installed',
          enabled: true,
          sourcePayload: null,
        },
        status: { state: 'Available' },
      },
      {
        apiVersion: 'agent.wecode.io/v1',
        kind: 'InstalledSkill',
        metadata: {
          name: 'personal-excel-helper',
          namespace: 'default',
          labels: { id: '88' },
        },
        spec: {
          source: {
            type: 'personal',
            skillKey: 'excel-helper',
            catalogItemId: 'personal/77',
          },
          skillRef: {
            kind: 'Skill',
            name: 'excel-helper',
            namespace: 'default',
            user_id: 1,
          },
          displayName: 'Excel Helper',
          description: 'Analyze Excel workbooks',
          version: '1.0.0',
          installState: 'installed',
          enabled: true,
          sourcePayload: null,
        },
        status: { state: 'Available' },
      },
    ],
  }
  const installedUploadedPersonalSkill = {
    apiVersion: 'agent.wecode.io/v1',
    kind: 'InstalledSkill',
    metadata: {
      name: 'personal-zip-helper',
      namespace: 'default',
      labels: { id: '89' },
    },
    spec: {
      source: {
        type: 'personal',
        skillKey: 'zip-helper',
        catalogItemId: 'personal/78',
      },
      skillRef: {
        kind: 'Skill',
        name: 'zip-helper',
        namespace: 'default',
        user_id: 1,
      },
      displayName: 'zip-helper',
      description: 'Uploaded helper',
      version: '1.0.0',
      installState: 'installed',
      enabled: true,
      sourcePayload: null,
    },
    status: { state: 'Available' },
  }
  const personalSkillsResponse = {
    items: [
      {
        apiVersion: 'agent.wecode.io/v1',
        kind: 'Skill',
        metadata: {
          name: 'excel-helper',
          namespace: 'default',
          labels: { id: '77' },
        },
        spec: {
          description: 'Analyze Excel workbooks',
          enabled: true,
          displayName: 'Excel Helper',
          version: '1.0.0',
          author: 'Alice',
          tags: ['personal'],
          prompt: 'Use spreadsheets carefully',
        },
      },
    ],
  }
  const uploadedPersonalSkill = {
    apiVersion: 'agent.wecode.io/v1',
    kind: 'Skill',
    metadata: {
      name: 'zip-helper',
      namespace: 'default',
      labels: { id: '78' },
    },
    spec: {
      description: 'Uploaded helper',
      enabled: true,
      displayName: 'zip-helper',
      version: '1.0.0',
      author: 'Alice',
      tags: ['personal'],
      prompt: 'Uploaded prompt',
    },
  }
  const installedMcpsResponse = {
    items: [
      {
        apiVersion: 'agent.wecode.io/v1',
        kind: 'InstalledMCP',
        metadata: {
          name: 'custom-docs',
          namespace: 'default',
          labels: { id: '7' },
        },
        spec: {
          source: {
            type: 'custom',
            serverKey: 'custom-docs',
          },
          displayName: 'Custom Docs MCP',
          description: 'Search custom docs',
          server: {
            type: 'streamable-http',
            url: 'https://mcp.example.com/docs',
          },
          installState: 'installed',
          enabled: true,
          sourcePayload: null,
        },
        status: { state: 'Available' },
      },
    ],
  }
  const providerServersResponse = {
    success: true,
    message: 'ok',
    servers: [
      {
        id: '@weibo/hot-search',
        name: 'Hot Search MCP',
        description: 'Read hot search data',
        type: 'streamable-http',
        base_url: 'https://mcp.example.com/hot-search',
        command: null,
        args: null,
        env: null,
        headers: null,
        is_active: true,
        provider: 'Weibo MCP Market',
        provider_url: null,
        logo_url: null,
        tags: ['search'],
        installState: 'not_installed',
        installedMcpId: null,
        enabled: false,
      },
    ],
  }
  const installedProviderMcp = {
    apiVersion: 'agent.wecode.io/v1',
    kind: 'InstalledMCP',
    metadata: {
      name: 'weibo-hot-search',
      namespace: 'default',
      labels: { id: '9' },
    },
    spec: {
      source: {
        type: 'provider',
        providerKey: 'mcp_router',
        serverKey: 'hot-search',
        catalogItemId: '@weibo/hot-search',
      },
      displayName: 'Hot Search MCP',
      description: 'Read hot search data',
      server: {
        type: 'streamable-http',
        url: 'https://mcp.example.com/hot-search',
      },
      installState: 'installed',
      enabled: true,
      sourcePayload: null,
    },
    status: { state: 'Available' },
  }
  const customMcpResponse = {
    apiVersion: 'agent.wecode.io/v1',
    kind: 'InstalledMCP',
    metadata: {
      name: 'local-docs',
      namespace: 'default',
      labels: { id: '8' },
    },
    spec: {
      source: {
        type: 'custom',
        serverKey: 'local-docs',
      },
      displayName: 'Local Docs',
      description: 'Local docs search',
      server: {
        type: 'streamable-http',
        url: 'https://mcp.example.com/local',
      },
      installState: 'installed',
      enabled: true,
      sourcePayload: null,
    },
    status: { state: 'Available' },
  }

  const providersResponse = {
    providers: [
      {
        key: 'mcp_router',
        name: '',
        name_en: 'MCP Router',
        description: 'MCP Router provider',
        discover_url: 'https://example.com/mcp',
        api_key_url: 'https://example.com/token',
        token_field_name: 'mcp_router',
        requires_token: true,
        has_token: true,
      },
    ],
  }

  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      let payload: unknown
      if (url.includes('/mcp-providers/mcp_router/servers')) {
        payload = providerServersResponse
      } else if (url.includes('/mcp-providers/keys')) {
        payload = { success: true, message: 'ok' }
      } else if (url.includes('/mcps/installed')) {
        payload = init?.method === 'PUT' ? installedMcpsResponse.items[0] : installedMcpsResponse
      } else if (url.includes('/mcps/install')) {
        payload = installedProviderMcp
      } else if (url.includes('/mcps/custom')) {
        payload = customMcpResponse
      } else if (url.includes('/v1/kinds/skills/upload')) {
        payload = uploadedPersonalSkill
      } else if (url.includes('/v1/kinds/skills')) {
        payload = personalSkillsResponse
      } else if (url.includes('/system-skills/install/personal')) {
        payload = installedUploadedPersonalSkill
      } else if (url.includes('/system-skills/installed')) {
        payload =
          init?.method === 'PUT' ? installedSkillsResponse.items[0] : installedSkillsResponse
      } else if (url.includes('/system-skills/providers')) {
        payload = providersResponse
      } else if (url.includes('/mcp-providers')) {
        payload = providersResponse
      } else {
        payload = skillsResponse
      }

      return Promise.resolve({
        ok: true,
        status: init?.method === 'DELETE' ? 204 : 200,
        json: () => Promise.resolve(payload),
      })
    })
  )
}

describe('App plugins route', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    )
    clearTestTransports()
    localStorage.clear()
    sessionStorage.clear()
    vi.stubEnv('DEV', false)
    mockViewport.isMobile = false
    workbenchValue.state.runtimeWork = null
    workbenchValue.state.currentRuntimeTask = null
    vi.mocked(workbenchValue.openRuntimeTask).mockReset().mockResolvedValue(undefined)
    vi.mocked(workbenchValue.startNewSkillChat).mockReset().mockResolvedValue(false)
    localCodexPluginMocks.listInstalledPlugins.mockReset().mockResolvedValue({ items: [] })
    localCodexPluginMocks.listSkills.mockReset().mockResolvedValue([])
    localPathMocks.exists.mockReset().mockResolvedValue(false)
    mockSystemSkillsFetch()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  test('keeps the workbench visible while the first plugin page loads', async () => {
    window.history.pushState({}, '', '/')
    let finishLoad!: () => void
    pluginRouteLoad.pending = new Promise(resolve => { finishLoad = resolve })

    renderApp()

    const composer = await screen.findByTestId('chat-message-input')
    try {
      await userEvent.click(screen.getByTestId('plugins-button'))
      await waitFor(() => expect(pluginRouteLoad.started).toHaveBeenCalledOnce())
      expect(window.location.pathname).toBe('/plugins')
      expect(composer).toBeVisible()
      expect(screen.queryByTestId('page-loading-state')).not.toBeInTheDocument()
    } finally {
      finishLoad()
      pluginRouteLoad.pending = null
    }
    expect(
      await screen.findByTestId('plugins-workspace', undefined, { timeout: 10000 })
    ).toBeInTheDocument()
    expect(screen.queryByTestId('plugins-sidebar-placeholder')).not.toBeInTheDocument()
  }, 15000)

  test('shows Sites as unavailable instead of calling a relative API in disconnected local mode', async () => {
    installTestTransport(() => null)
    window.__KCODER_STUDIO_RUNTIME_CONFIG__ = {
      ...window.__KCODER_STUDIO_RUNTIME_CONFIG__,
      runtimeMode: 'local-first',
    }
    vi.mocked(fetch).mockResolvedValue({
      ok: false,
      status: 500,
      text: () => Promise.resolve('Internal server error'),
    } as Response)
    window.history.pushState({}, '', '/sites')

    renderApp()

    expect(await screen.findByTestId('sites-unavailable-state')).toHaveTextContent(
      '站点功能尚未推出'
    )
    expect(fetch).not.toHaveBeenCalled()
    expect(screen.queryByText('Internal server error')).not.toBeInTheDocument()
  })

  test('loads Sites from the authenticated cloud Backend in local mode', async () => {
    installTestTransport(() => null)
    window.__KCODER_STUDIO_RUNTIME_CONFIG__ = {
      ...window.__KCODER_STUDIO_RUNTIME_CONFIG__,
      runtimeMode: 'local-first',
    }
    localStorage.setItem(
      'wework.cloudConnection',
      JSON.stringify({
        backendUrl: 'http://127.0.0.1:9100',
        apiBaseUrl: 'http://127.0.0.1:9100/api',
        socketBaseUrl: 'http://127.0.0.1:9100',
        socketPath: '/socket.io',
        token: 'cloud-secret',
        tokenExpiresAt: null,
        user: { id: 7, user_name: 'alice', email: 'alice@example.com' },
        connectedAt: '2026-07-15T00:00:00.000Z',
      })
    )
    vi.mocked(fetch).mockImplementation(async input => {
      const url = String(input)
      if (url.endsWith('/users/me')) {
        return {
          ok: true,
          status: 200,
          json: () => Promise.resolve({ id: 7, user_name: 'alice', email: 'alice@example.com' }),
        } as Response
      }
      if (url.includes('/sites?')) {
        return {
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              items: [
                {
                  siteid: 'site-cloud-1',
                  name: '云端站点',
                  internal_url: 'http://sites.internal/cloud',
                  external_url: null,
                  publish_status: 'unpublished',
                  thumbnail_url: null,
                },
              ],
              total: 1,
              offset: 0,
              limit: 20,
            }),
        } as Response
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    window.history.pushState({}, '', '/sites')

    renderApp()

    expect(await screen.findByText('云端站点')).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:9100/api/sites?offset=0&limit=20',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer cloud-secret' }),
      })
    )
  })

  test('renders Sites and starts a chat with the installed Codex Sites plugin', async () => {
    localStorage.setItem('auth_token', 'wegent-secret')
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          items: [
            {
              siteid: 'site-1',
              name: '产品发布页',
              internal_url: 'http://sites.internal/product',
              external_url: null,
              publish_status: 'unpublished',
              thumbnail_url: null,
            },
          ],
          total: 1,
          offset: 0,
          limit: 20,
        }),
    } as Response)
    localCodexPluginMocks.listInstalledPlugins.mockResolvedValue({
      items: [installedCodexSitesPlugin()],
    })
    window.history.pushState({}, '', '/sites')

    renderApp()
    await updateAppPreferences({ experimentalFeaturesEnabled: true })

    expect(await screen.findByTestId('sites-workspace')).toBeInTheDocument()
    expect(await screen.findByText('产品发布页')).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledWith(
      '/api/sites?offset=0&limit=20',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer wegent-secret' }),
      })
    )
    expect(await screen.findByTestId('sites-button')).toHaveAttribute('aria-current', 'page')

    await userEvent.click(screen.getByTestId('sites-create-button'))

    await waitFor(() => expect(window.location.pathname).toBe('/'))
    expect(localCodexPluginMocks.listInstalledPlugins).toHaveBeenCalledTimes(1)
    expect(workbenchValue.startNewSkillChat).not.toHaveBeenCalled()
    expect(JSON.parse(sessionStorage.getItem('kcoder:pending-plugin-trial') ?? '{}')).toMatchObject(
      {
        input: '[$Sites](plugin://sites@openai-bundled) ',
        pluginName: 'Sites',
      }
    )
  })

  test('falls back to the Wegent Backend Sites skill when Codex Sites is unavailable', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ items: [], total: 0, offset: 0, limit: 20 }),
    } as Response)
    vi.mocked(workbenchValue.startNewSkillChat).mockResolvedValue(true)
    window.history.pushState({}, '', '/sites')

    renderApp()

    await userEvent.click(await screen.findByTestId('sites-create-button'))

    expect(workbenchValue.startNewSkillChat).toHaveBeenCalledWith(['sites:sites-building'], {
      allowLocalSkills: false,
    })
  })

  test('uses the Codex Sites plugin reference when the native bundled Sites skill is available', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ items: [], total: 0, offset: 0, limit: 20 }),
    } as Response)
    localCodexPluginMocks.listSkills.mockResolvedValue([
      {
        name: 'sites:sites-building',
        description: 'Build websites with Sites',
        path: '/Users/alice/.codex/plugins/cache/openai-bundled/sites/0.1.27/skills/sites-building/SKILL.md',
        source: 'codex',
        origin: 'local',
        plugin_name: 'sites',
        plugin_provider: 'openai-bundled',
      } satisfies LocalDeviceSkill,
    ])
    window.history.pushState({}, '', '/sites')

    renderApp()

    await userEvent.click(await screen.findByTestId('sites-create-button'))

    await waitFor(() => expect(window.location.pathname).toBe('/'))
    expect(localCodexPluginMocks.listSkills).toHaveBeenCalledWith({ forceReload: true })
    expect(workbenchValue.startNewSkillChat).not.toHaveBeenCalled()
    expect(JSON.parse(sessionStorage.getItem('kcoder:pending-plugin-trial') ?? '{}')).toMatchObject(
      {
        input: '[$Sites](plugin://sites@openai-bundled) ',
        pluginName: 'Sites',
      }
    )
  })

  test('uses the Codex Sites plugin reference when its native plugin cache exists', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ items: [], total: 0, offset: 0, limit: 20 }),
    } as Response)
    localPathMocks.exists.mockImplementation(path =>
      Promise.resolve(path === '/Users/test/.codex/plugins/cache/openai-bundled/sites')
    )
    window.history.pushState({}, '', '/sites')

    renderApp()

    await userEvent.click(await screen.findByTestId('sites-create-button'))

    await waitFor(() => expect(window.location.pathname).toBe('/'))
    expect(localPathMocks.exists).toHaveBeenCalledWith(
      '/Users/test/.codex/plugins/cache/openai-bundled/sites'
    )
    expect(workbenchValue.startNewSkillChat).not.toHaveBeenCalled()
    expect(JSON.parse(sessionStorage.getItem('kcoder:pending-plugin-trial') ?? '{}')).toMatchObject(
      {
        input: '[$Sites](plugin://sites@openai-bundled) ',
        pluginName: 'Sites',
      }
    )
  })

  test('opens a runtime task from the plugins sidebar and leaves the plugins route', async () => {
    const workspacePath = '/Users/alice/Documents/Codex/plugin-task'
    workbenchValue.state.runtimeWork = {
      projects: [],
      chats: [
        {
          deviceId: 'local-device',
          deviceName: 'Local Mac',
          deviceStatus: 'online',
          available: true,
          workspacePath,
          workspaceKind: 'chat',
          tasks: [
            {
              taskId: 'plugin-task',
              workspacePath,
              workspaceKind: 'chat',
              title: 'Return to task',
              runtime: 'codex',
            },
          ],
        },
      ],
      totalTasks: 1,
    }
    window.history.pushState({}, '', '/plugins')

    renderApp()

    await userEvent.click(await screen.findByTestId('runtime-local-task-row-plugin-task'))

    await waitFor(() => {
      expect(workbenchValue.openRuntimeTask).toHaveBeenCalledWith({
        deviceId: 'local-device',
        workspacePath,
        taskId: 'plugin-task',
      })
      expect(window.location.pathname).toBe('/runtime-tasks')
    })
    expect(window.location.search).toBe('?deviceId=local-device&taskId=plugin-task')
    expect(screen.queryByTestId('plugins-workspace')).not.toBeInTheDocument()
  })

  test.each(['/plugins', '/plugins/manage', '/plugins/create'])(
    'keeps the selected Gateway group chat entry available on %s',
    async route => {
      const devices = workbenchValue.state.devices
      const token = document.createElement('meta')
      token.name = 'kcoder-rpc-token'
      token.content = 'fixture-token'
      document.head.append(token)
      workbenchValue.state.devices = [{
        id: 1,
        device_id: 'fixture-host',
        name: 'Fixture host',
        status: 'online',
        is_default: true,
        capabilities: ['kcoder-gateway', 'kcoder-gateway-local'],
      }]
      try {
        window.history.pushState({}, '', route === '/plugins' ? '/' : route)
        renderApp()
        const groupChat = () => screen.findByRole('button', { name: '群聊', exact: true })
        if (route === '/plugins') {
          expect(await groupChat()).toBeVisible()
          await userEvent.click(screen.getByTestId('plugins-button'))
          await waitFor(() => expect(window.location.pathname).toBe(route))
        }
        await userEvent.click(await groupChat())
        await waitFor(() => expect(window.location.pathname).toBe('/group-chat'))
      } finally {
        token.remove()
        workbenchValue.state.devices = devices
      }
    }
  )

  test('preserves the workbench composer while visiting plugins', async () => {
    window.history.pushState({}, '', '/')

    renderApp()

    const composer = await screen.findByTestId('chat-message-input')
    fireEvent.input(composer, { target: { textContent: '保留这段草稿' } })
    await userEvent.click(screen.getByTestId('plugins-button'))
    expect(await screen.findByTestId('plugins-workspace')).toBeInTheDocument()

    window.history.pushState({}, '', '/')
    window.dispatchEvent(new PopStateEvent('popstate'))

    await waitFor(() => expect(window.location.pathname).toBe('/'))
    expect(screen.getByTestId('chat-message-input')).toBe(composer)
  })

  test('keeps the sidebar scroll position when opening plugins and returning to the workbench', async () => {
    setSidebarChats('first-chat', 'second-chat', 'third-chat')
    window.history.pushState({}, '', '/')
    renderApp()

    const workbenchScroll = await screen.findByTestId('sidebar-worklists-scroll')
    workbenchScroll.scrollTop = 180
    fireEvent.scroll(workbenchScroll)
    expect(workbenchScroll).toHaveAttribute('data-scrolled', 'true')

    await userEvent.click(within(workbenchScroll).getByTestId('plugins-button'))
    const pluginsPage = await screen.findByTestId('plugins-page', undefined, { timeout: 10000 })
    const pluginsScroll = within(pluginsPage).getByTestId('sidebar-worklists-scroll')
    expect(pluginsScroll).toBeVisible()
    expect(workbenchScroll).not.toBeVisible()
    await waitFor(() => expect(pluginsScroll.scrollTop).toBe(180))
    expect(pluginsScroll).toHaveAttribute('data-scrolled', 'true')

    window.history.pushState({}, '', '/')
    fireEvent(window, new PopStateEvent('popstate'))
    await waitFor(() => expect(workbenchScroll).toBeVisible())
    expect(workbenchScroll.scrollTop).toBe(180)
  }, 15000)

  test('does not auto-scroll the plugin sidebar or the retained hidden workbench to a selected task', async ({
    onTestFinished,
  }) => {
    const scrollIntoView = vi.fn()
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })
    onTestFinished(() => {
      if (descriptor) Object.defineProperty(Element.prototype, 'scrollIntoView', descriptor)
      else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    })
    const address = setSidebarChats('original-chat', 'changed-chat')
    workbenchValue.state.currentRuntimeTask = { ...address, taskId: 'original-chat' }
    window.history.pushState({}, '', '/')
    const { refresh } = renderApp()

    const workbenchScroll = await screen.findByTestId('sidebar-worklists-scroll')
    const originalRow = within(workbenchScroll).getByTestId('runtime-local-task-row-original-chat')
    expect(originalRow).toBeVisible()
    expect(scrollIntoView.mock.contexts).toContain(originalRow)
    scrollIntoView.mockClear()

    await userEvent.click(within(workbenchScroll).getByTestId('plugins-button'))
    const pluginsPage = await screen.findByTestId('plugins-page', undefined, { timeout: 10000 })
    expect(workbenchScroll).not.toBeVisible()
    expect(within(pluginsPage).getByTestId('runtime-local-task-row-original-chat')).toBeVisible()
    expect(scrollIntoView).not.toHaveBeenCalled()

    workbenchValue.state.currentRuntimeTask = { ...address, taskId: 'changed-chat' }
    refresh()

    expect(within(workbenchScroll).getByTestId('runtime-local-task-row-changed-chat')).not.toBeVisible()
    expect(within(pluginsPage).getByTestId('runtime-local-task-row-changed-chat')).toBeVisible()
    expect(scrollIntoView).not.toHaveBeenCalled()
  }, 15000)

  test('renders the plugins page on direct /plugins visit', async ({ onTestFinished }) => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
    onTestFinished(() => { platform.mockRestore() })
    window.history.pushState({}, '', '/plugins')

    renderApp()

    await screen.findByTestId('plugins-workspace')
    const pluginsDragRegion = within(screen.getByTestId('plugins-topbar-drag-region')).getByTestId(
      'macos-titlebar-drag-region'
    )

    expect(pluginsDragRegion).toHaveAttribute('data-kcoder-drag-region')
    expect(screen.getByTestId('plugins-topbar-drag-region')).toContainElement(pluginsDragRegion)
    expect(screen.getByTestId('runtime-search-button')).toBeInTheDocument()
    expect(await screen.findByTestId('plugins-workspace')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '插件' })).toBeInTheDocument()
    expect(await screen.findByTestId('plugins-no-marketplace-welcome')).toBeInTheDocument()
    expect(screen.queryByTestId('plugins-search-input')).not.toBeInTheDocument()
    expect(screen.queryByTestId('plugins-installed-strip')).not.toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: '技能' })).not.toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'MCP' })).not.toBeInTheDocument()
  })

  test('collapses and expands the desktop sidebar on plugin routes', async () => {
    window.history.pushState({}, '', '/plugins')

    renderApp()

    expect(await screen.findByTestId('plugins-workspace')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('collapse-sidebar-button'))

    expect(screen.getByTestId('expand-sidebar-button')).toBeInTheDocument()
    expect(screen.getByTestId('plugins-topbar')).toHaveClass('h-14', 'px-5')

    await userEvent.click(screen.getByTestId('expand-sidebar-button'))
    expect(screen.getByTestId('plugins-button')).toBeInTheDocument()
  })

  test('does not reserve traffic light space on collapsed plugin routes in Gateway', async () => {
    installTestTransport(() => null)
    localStorage.setItem('wework.desktop.sidebar.collapsed', 'true')
    window.history.pushState({}, '', '/plugins')

    renderApp()

    expect(await screen.findByTestId('plugins-workspace')).toBeInTheDocument()

    expect(screen.queryByTestId('chrome-titlebar')).not.toBeInTheDocument()
    expect(screen.getByTestId('plugins-topbar')).toHaveClass('h-14', 'px-5')
    expect(screen.getByTestId('plugins-topbar').style.paddingLeft).toBe('')
  })

  test('collapses and expands the desktop sidebar on plugin management route', async () => {
    window.history.pushState({}, '', '/plugins/manage')

    renderApp()

    expect(await screen.findByText('暂无已安装插件')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('collapse-sidebar-button'))

    expect(screen.getByTestId('expand-sidebar-button')).toBeInTheDocument()

    await userEvent.click(screen.getByTestId('expand-sidebar-button'))
    expect(screen.getByTestId('plugins-button')).toBeInTheDocument()
  })

  test('uses the mobile shell for plugins route at the shared mobile breakpoint', async () => {
    mockViewport.isMobile = true
    window.history.pushState({}, '', '/plugins')

    renderApp()

    expect(screen.getByTestId('open-mobile-drawer-button')).toBeInTheDocument()
    expect(screen.queryByTestId('collapse-sidebar-button')).not.toBeInTheDocument()
    expect(await screen.findByTestId('plugins-workspace')).toBeInTheDocument()
    expect(await screen.findByTestId('plugins-no-marketplace-welcome')).toBeInTheDocument()
    expect(screen.queryByTestId('plugins-create-button')).not.toBeInTheDocument()
    expect(screen.queryByTestId('plugins-marketplace-selector')).not.toBeInTheDocument()
  })

  test('opens plugins from the mobile settings menu', async () => {
    mockViewport.isMobile = true
    window.history.pushState({}, '', '/plugins')

    renderApp()

    expect(await screen.findByTestId('plugins-workspace')).toBeInTheDocument()

    await userEvent.click(screen.getByTestId('open-mobile-drawer-button'))
    await userEvent.click(screen.getByTestId('mobile-settings-button'))

    expect(screen.getByTestId('mobile-settings-page')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-settings-plugins-button')).toBeInTheDocument()
    expect(window.location.pathname).toBe('/plugins')
  })

  test('uses the mobile shell for plugin management route at the shared mobile breakpoint', async () => {
    mockViewport.isMobile = true
    window.history.pushState({}, '', '/plugins/manage')

    renderApp()

    expect(screen.getByTestId('open-mobile-drawer-button')).toBeInTheDocument()
    expect(screen.queryByTestId('collapse-sidebar-button')).not.toBeInTheDocument()
    expect(await screen.findByText('暂无已安装插件')).toBeInTheDocument()
  })

  test('navigates to plugin management from the manage button', async () => {
    window.history.pushState({}, '', '/plugins')

    renderApp()

    await userEvent.click(screen.getByTestId('plugins-manage-button'))

    await waitFor(() => expect(window.location.pathname).toBe('/plugins/manage'))
    expect(screen.getByTestId('plugins-button')).toBeInTheDocument()
    expect(screen.getByText('管理')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '插件 0' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'MCP 1' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '市场 1' })).toBeInTheDocument()
    expect(await screen.findByText('暂无已安装插件')).toBeInTheDocument()
    expect(screen.queryByPlaceholderText('供应商 Token')).not.toBeInTheDocument()
  })

  test('renders plugin management on direct /plugins/manage visit', async () => {
    window.history.pushState({}, '', '/plugins/manage')

    renderApp()

    expect(screen.getByTestId('plugins-button')).toBeInTheDocument()
    expect(screen.getByTestId('runtime-search-button')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('搜索插件')).toBeInTheDocument()
    expect(await screen.findByText('暂无已安装插件')).toBeInTheDocument()
    expect(
      vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/api/plugins/installed'))
    ).toBe(false)
  })

  test('keeps installed plugin switch knobs anchored inside the track', async () => {
    window.history.pushState({}, '', '/plugins/manage')

    renderApp()

    await userEvent.click(await screen.findByRole('tab', { name: 'MCP 1' }))
    const switchKnob = (await screen.findByTestId('installed-mcp-toggle-7')).querySelector('span')

    expect(switchKnob).toHaveClass('left-1')
  })

  test('toggles installed MCPs from management page', async () => {
    window.history.pushState({}, '', '/plugins/manage')

    renderApp()

    await userEvent.click(await screen.findByRole('tab', { name: 'MCP 1' }))
    expect(await screen.findByText('Custom Docs MCP')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('installed-mcp-toggle-7'))

    expect(fetch).toHaveBeenCalledWith(
      '/api/mcps/installed/7',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ enabled: false }),
      })
    )
  })

  test('creates custom MCPs from management page', async () => {
    window.history.pushState({}, '', '/plugins/manage')

    renderApp()

    await userEvent.click(screen.getByTestId('plugin-management-create-button'))
    await userEvent.click(screen.getByTestId('plugins-create-mcp-option'))
    fireEvent.change(screen.getByTestId('custom-mcp-name-input'), {
      target: { value: 'local-docs' },
    })
    fireEvent.change(screen.getByTestId('custom-mcp-display-name-input'), {
      target: { value: 'Local Docs' },
    })
    fireEvent.change(screen.getByTestId('custom-mcp-url-input'), {
      target: { value: 'https://mcp.example.com/local' },
    })
    await userEvent.click(screen.getByTestId('custom-mcp-submit-button'))

    await userEvent.click(await screen.findByRole('tab', { name: 'MCP 2' }))
    expect(await screen.findByText('Local Docs')).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledWith(
      '/api/mcps/custom',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          name: 'local-docs',
          displayName: 'Local Docs',
          description: '',
          server: {
            type: 'streamable-http',
            url: 'https://mcp.example.com/local',
            base_url: 'https://mcp.example.com/local',
          },
          enabled: true,
        }),
      })
    )
  })

  test('configures provider token and installs provider MCPs', async () => {
    window.history.pushState({}, '', '/plugins/manage')

    renderApp()

    await userEvent.click(await screen.findByRole('tab', { name: '市场 1' }))
    expect(screen.getByText('MCP Router')).toBeInTheDocument()
    fireEvent.change(screen.getByTestId('mcp-provider-token-mcp_router'), {
      target: { value: 'token' },
    })
    await userEvent.click(screen.getByTestId('mcp-provider-save-token-mcp_router'))

    expect(await screen.findByText('Hot Search MCP')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('mcp-provider-install--weibo-hot-search'))

    await userEvent.click(await screen.findByRole('tab', { name: 'MCP 2' }))
    expect(await screen.findByText('Hot Search MCP')).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledWith(
      '/api/mcp-providers/keys',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ mcp_router: 'token' }),
      })
    )
    expect(fetch).toHaveBeenCalledWith(
      '/api/mcps/install',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"providerKey":"mcp_router"'),
      })
    )
  })

  test('toggles installed system skills from management page', async () => {
    window.history.pushState({}, '', '/plugins/manage')

    renderApp()

    await userEvent.click(await screen.findByRole('tab', { name: '技能 2' }))

    expect(await screen.findByText('wehot')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('installed-skill-toggle-42'))

    expect(fetch).toHaveBeenCalledWith(
      '/api/system-skills/installed/42',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ enabled: false }),
      })
    )
  })

  test('uninstalls system skills from management page', async () => {
    window.history.pushState({}, '', '/plugins/manage')

    renderApp()

    await userEvent.click(await screen.findByRole('tab', { name: '技能 2' }))
    expect(await screen.findByText('wehot')).toBeInTheDocument()

    await userEvent.click(screen.getByTestId('installed-skill-uninstall-42'))

    await waitFor(() => expect(screen.queryByText('wehot')).not.toBeInTheDocument())
    expect(fetch).toHaveBeenCalledWith(
      '/api/system-skills/installed/42',
      expect.objectContaining({ method: 'DELETE' })
    )
  })

  test('shows and uninstalls personal skills from management page', async () => {
    window.history.pushState({}, '', '/plugins/manage')

    renderApp()

    await userEvent.click(await screen.findByRole('tab', { name: '技能 2' }))
    expect(await screen.findByText('Excel Helper')).toBeInTheDocument()
    expect(screen.getByText('Analyze Excel workbooks')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('installed-skill-toggle-88'))

    expect(fetch).toHaveBeenCalledWith(
      '/api/system-skills/installed/88',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ enabled: false }),
      })
    )

    await userEvent.click(screen.getByTestId('installed-skill-uninstall-88'))

    await waitFor(() => expect(screen.queryByText('Excel Helper')).not.toBeInTheDocument())
    expect(fetch).toHaveBeenCalledWith(
      '/api/system-skills/installed/88',
      expect.objectContaining({ method: 'DELETE' })
    )
  })

  test('opens the management create menu and uploads a personal skill', async () => {
    window.history.pushState({}, '', '/plugins/manage')

    renderApp()

    await userEvent.click(screen.getByTestId('plugin-management-create-button'))
    expect(screen.getByTestId('plugins-create-skill-option')).toBeInTheDocument()
    expect(screen.getByTestId('plugins-create-mcp-option')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('plugins-create-skill-option'))

    expect(screen.getByRole('dialog')).toBeInTheDocument()
    const upload = screen.getByTestId('skill-upload-file-input')
    const file = createSkillZipFile('zip-helper', true)
    await userEvent.upload(upload, file)

    expect(await screen.findByDisplayValue('zip-helper')).toBeInTheDocument()
    expect(screen.getByText('Uploaded helper')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('skill-upload-confirm-button'))

    await userEvent.click(await screen.findByRole('tab', { name: '技能 3' }))
    expect(await screen.findByText('zip-helper')).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledWith(
      '/api/v1/kinds/skills/upload',
      expect.objectContaining({
        method: 'POST',
        body: expect.any(FormData),
      })
    )
    expect(fetch).toHaveBeenCalledWith(
      '/api/system-skills/install/personal',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ skillId: 78 }),
      })
    )
  })

  test.each(['/plugins', '/plugins/manage', '/plugins/create'])(
    'compact %s pages keep navigation over the content and restore wide preference',
    async route => {
      const width = window.innerWidth
      Object.defineProperty(window, 'innerWidth', { value: 400, configurable: true })
      localStorage.setItem('kcoder.desktop.sidebar.collapsed', 'false')
      window.history.pushState({}, '', route)
      renderApp()
      try {
        const sidebar = await screen.findByTestId('desktop-sidebar')
        await waitFor(() => expect(sidebar).toHaveStyle({ width: '0px' }))
        const toggle = await screen.findByTestId('expand-sidebar-button')
        await userEvent.click(toggle)
        const menu = await screen.findByTestId('mobile-drawer')
        expect(menu).toHaveAttribute('role', 'dialog')
        expect(screen.getByTestId('mobile-drawer-close')).toHaveFocus()
        await userEvent.keyboard('{Shift>}{Tab}{/Shift}')
        expect(screen.getByTestId('mobile-new-chat-button')).toHaveFocus()
        await userEvent.keyboard('{Tab}')
        expect(screen.getByTestId('mobile-drawer-close')).toHaveFocus()
        await userEvent.keyboard('{Escape}')
        expect(screen.queryByTestId('mobile-drawer')).toBeNull()
        expect(toggle).toHaveFocus()
        expect(localStorage.getItem('kcoder.desktop.sidebar.collapsed')).toBe('false')
        Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true })
        fireEvent.resize(window)
        await waitFor(() => expect(sidebar).toHaveStyle({ width: '240px' }))
      } finally {
        Object.defineProperty(window, 'innerWidth', { value: width, configurable: true })
      }
    }
  )

  test('the retained hidden workbench does not intercept plugin navigation requests', async () => {
    const width = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true })
    window.history.pushState({}, '', '/')
    renderApp()
    await userEvent.click(screen.getByTestId('plugins-button'))
    await screen.findByTestId('plugins-workspace')
    const preference = localStorage.getItem('kcoder.desktop.sidebar.collapsed')
    try {
      Object.defineProperty(window, 'innerWidth', { value: 400, configurable: true })
      fireEvent.resize(window)
      const { dispatchToggleSidebarShortcut } = await import('@/lib/keybindings')
      fireEvent(window, new Event('resize'))
      dispatchToggleSidebarShortcut()
      await screen.findByTestId('mobile-drawer')
      expect(localStorage.getItem('kcoder.desktop.sidebar.collapsed')).toBe(preference)
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: width, configurable: true })
    }
  })
})
