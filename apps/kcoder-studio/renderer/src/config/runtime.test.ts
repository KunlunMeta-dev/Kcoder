import { afterEach, describe, expect, test, vi } from 'vitest'
import { getRuntimeConfig, stripAppBasePath } from './runtime'

describe('getRuntimeConfig', () => {
  afterEach(() => {
    delete window.__KCODER_STUDIO_RUNTIME_CONFIG__
    vi.unstubAllEnvs()
  })

  test('reads cloud device scaling wiki URL from wework frontend config', () => {
    vi.stubEnv(
      'VITE_CLOUD_DEVICE_SCALING_WIKI_URL',
      'https://wiki.example.com/cloud-device-scaling'
    )

    expect(getRuntimeConfig().cloudDeviceScalingWikiUrl).toBe(
      'https://wiki.example.com/cloud-device-scaling'
    )
  })

  test('a portable asset base keeps root Gateway routes and nested task links canonical', () => {
    vi.stubEnv('BASE_URL', './')
    vi.stubEnv('VITE_APP_BASE_PATH', '')
    const gateway = document.createElement('meta')
    gateway.name = 'kcoder-rpc-token'
    gateway.content = 'cookie'
    document.head.append(gateway)
    try {
      expect(getRuntimeConfig()).toMatchObject({ appBasePath: '', apiBaseUrl: '/api', socketPath: '/socket.io' })
      expect(stripAppBasePath('/settings/tools')).toBe('/settings/tools')
      vi.stubEnv('VITE_APP_BASE_PATH', './')
      expect(getRuntimeConfig().appBasePath).toBe('')
    } finally {
      gateway.remove()
    }
  })

  test('uses an injected Gateway route prefix for the shared public relay', () => {
    vi.stubEnv('BASE_URL', './')
    delete window.__KCODER_STUDIO_RUNTIME_CONFIG__
    const meta = document.createElement('meta')
    meta.name = 'kcoder-app-base-path'
    meta.content = '/g/gateway-one'
    document.head.append(meta)

    expect(getRuntimeConfig().appBasePath).toBe('/g/gateway-one')
    expect(getRuntimeConfig().apiBaseUrl).toBe('/g/gateway-one/api')
    meta.remove()
  })

  test('keeps Gateway requests on its own origin when legacy backend settings are present', () => {
    vi.stubEnv('VITE_WEGENT_BACKEND_URL', 'https://cloud.example.com/api')
    vi.stubEnv('VITE_WEGENT_SOCKET_URL', 'wss://cloud.example.com')
    window.__KCODER_STUDIO_RUNTIME_CONFIG__ = {
      appBasePath: '/legacy',
      apiBaseUrl: 'https://legacy.example.com/api',
      socketBaseUrl: 'https://legacy.example.com',
      socketPath: '/legacy/socket.io',
      runtimeMode: 'backend',
    }
    const marker = document.createElement('meta')
    marker.name = 'kcoder-rpc-token'
    marker.content = 'cookie'
    const prefix = document.createElement('meta')
    prefix.name = 'kcoder-app-base-path'
    prefix.content = '/g/gateway-one'
    document.head.append(marker, prefix)

    try {
      expect(getRuntimeConfig()).toMatchObject({
        apiBaseUrl: '/g/gateway-one/api',
        socketBaseUrl: window.location.origin,
        socketPath: '/g/gateway-one/socket.io',
        wegentBackendUrl: '',
        runtimeMode: 'local-first',
      })
    } finally {
      marker.remove()
      prefix.remove()
    }
  })

  test('reads the default Wegent Backend URL from build-time config', () => {
    delete window.__KCODER_STUDIO_RUNTIME_CONFIG__
    vi.stubEnv('VITE_WEGENT_BACKEND_URL', 'https://cloud.example.com/api')

    expect(getRuntimeConfig().wegentBackendUrl).toBe('https://cloud.example.com')
    expect(getRuntimeConfig().apiBaseUrl).toBe('https://cloud.example.com/api')
    expect(getRuntimeConfig().socketBaseUrl).toBe('https://cloud.example.com')
  })

  test('uses the optional Wegent Socket URL from build-time config', () => {
    delete window.__KCODER_STUDIO_RUNTIME_CONFIG__
    vi.stubEnv('VITE_WEGENT_BACKEND_URL', 'https://cloud.example.com/api')
    vi.stubEnv('VITE_WEGENT_SOCKET_URL', 'wss://wss-cloud.example.com/')

    expect(getRuntimeConfig().socketBaseUrl).toBe('wss://wss-cloud.example.com')
  })

  test('prefers the runtime default Wegent Backend URL over build-time config', () => {
    vi.stubEnv('VITE_WEGENT_BACKEND_URL', 'https://build.example.com')
    window.__KCODER_STUDIO_RUNTIME_CONFIG__ = {
      wegentBackendUrl: 'https://runtime.example.com',
    }

    expect(getRuntimeConfig().wegentBackendUrl).toBe('https://runtime.example.com')
  })

  test('prefers runtime config over the configured backend URL', () => {
    vi.stubEnv('VITE_WEGENT_BACKEND_URL', 'http://build.example.com')
    window.__KCODER_STUDIO_RUNTIME_CONFIG__ = {
      apiBaseUrl: 'http://runtime.example.com/api',
      socketBaseUrl: 'http://runtime.example.com',
      socketPath: '/socket.io',
      runtimeMode: 'backend',
    }

    const config = getRuntimeConfig()

    expect(config.apiBaseUrl).toBe('http://runtime.example.com/api')
    expect(config.socketBaseUrl).toBe('http://runtime.example.com')
    expect(config.socketPath).toBe('/socket.io')
    expect(config.runtimeMode).toBe('backend')
  })

  test('defaults to local-first mode without explicit runtime config', () => {
    expect(getRuntimeConfig().runtimeMode).toBe('local-first')
  })

  test('uses local-first mode from runtime config override', () => {
    window.__KCODER_STUDIO_RUNTIME_CONFIG__ = {
      runtimeMode: 'local-first',
    }

    expect(getRuntimeConfig().runtimeMode).toBe('local-first')
  })

  test('uses local-first mode from build-time environment', () => {
    vi.stubEnv('VITE_KCODER_STUDIO_RUNTIME_MODE', 'local-first')

    expect(getRuntimeConfig().runtimeMode).toBe('local-first')
  })

  test('uses backend mode from build-time environment', () => {
    vi.stubEnv('VITE_KCODER_STUDIO_RUNTIME_MODE', 'backend')

    expect(getRuntimeConfig().runtimeMode).toBe('backend')
  })

  test('ignores invalid runtime modes', () => {
    vi.stubEnv('VITE_KCODER_STUDIO_RUNTIME_MODE', 'invalid-mode')
    window.__KCODER_STUDIO_RUNTIME_CONFIG__ = {
      runtimeMode: 'invalid-runtime-mode' as never,
    }

    expect(getRuntimeConfig().runtimeMode).toBe('local-first')
  })
})
