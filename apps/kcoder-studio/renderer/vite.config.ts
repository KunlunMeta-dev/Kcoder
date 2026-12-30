import path from 'path'
import fs from 'fs'
import { execFileSync } from 'node:child_process'
import { createLogger, defineConfig, normalizePath } from 'vite'
import react from '@vitejs/plugin-react'
import { fileViewerRenderers } from '@file-viewer/vite-plugin'
import { configDefaults } from 'vitest/config'
import { mountedLazyImports } from './plugins/mounted-lazy-imports'
import { createInitialChunkName } from './plugins/initial-chunks'
import { bootLoading } from './plugins/boot-loading'

function normalizeBackendUrl(value: string): string {
  const url = new URL(value)
  const segments = url.pathname.split('/').filter(Boolean)
  const apiIndex = segments.indexOf('api')
  const backendSegments = apiIndex >= 0 ? segments.slice(0, apiIndex) : segments
  url.pathname = backendSegments.length > 0 ? `/${backendSegments.join('/')}` : '/'
  return url.toString().replace(/\/$/, '')
}

const configuredBackendUrl = process.env.VITE_WEGENT_BACKEND_URL?.trim()
const backendProxyTarget = configuredBackendUrl ? normalizeBackendUrl(configuredBackendUrl) : undefined
const socketProxyTarget = process.env.VITE_WEGENT_SOCKET_URL?.trim() || backendProxyTarget
// The Gateway mounts one build at different prefixes. Lazy dependencies
// must resolve against their importing module, including on nested routes.
function appBasePath(command: 'serve' | 'build') {
  const base = process.env.VITE_APP_BASE_PATH || (command === 'build' ? './' : '/')
  return base.endsWith('/') ? base : `${base}/`
}
const packageJson = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf-8')
) as {
  version?: string
}
const startupEntry = normalizePath(path.resolve(__dirname, 'src/startup.ts'))
const documentPreviewEntry = normalizePath(path.resolve(__dirname, 'external-file-preview.html'))
const workbenchEntry = normalizePath(path.resolve(__dirname, 'index.html'))
const initialChunkName = createInitialChunkName(startupEntry, [documentPreviewEntry], workbenchEntry)
const buildIdentity = (() => {
  try {
    const cwd = path.resolve(__dirname, '../../..')
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    const dirty = Boolean(execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim())
    return { commit, dirty }
  } catch { return { commit: 'unknown', dirty: true } }
})()
const internalExtensionsDir = path.resolve(__dirname, './wecode/extensions')
const extensionsDir = fs.existsSync(path.join(internalExtensionsDir, 'apps.tsx'))
  ? internalExtensionsDir
  : path.resolve(__dirname, './src/extensions')
const logger = createLogger()
const defaultWarn = logger.warn.bind(logger)
const browserExternalPackages = ['/avsc/', '/ag-psd/', '/jszip/', '/@ljheee/xmind-parser/']

logger.warn = (message, options) => {
  const isKnownBrowserExternal =
    message.includes('has been externalized for browser compatibility') &&
    browserExternalPackages.some(packagePath => message.includes(packagePath))
  if (!isKnownBrowserExternal) defaultWarn(message, options)
}

export default defineConfig(({ mode, command }) => ({
  base: appBasePath(command),
  customLogger: logger,
  experimental: {
    bundledDev: mode !== 'test' && process.env.KCODER_STUDIO_VITE_BUNDLED_DEV === '1',
  },
  plugins: [
    { name: 'kcoder-initial-chunks', apply: 'build', buildStart: initialChunkName.buildStart },
    bootLoading(startupEntry, appBasePath(command), command),
    mountedLazyImports(),
    react(),
    fileViewerRenderers({
      preset: 'auto',
      autoPresets: ['office', 'lite', 'engineering'],
      // The workspace viewer passes these presets to its own instance registry
      // and loads on demand. Global HTML injection would load every renderer
      // (PDF, 3D, CAD, OFD...) at startup.
      inject: false,
      // Unit tests must not rewrite assets watched by a shared development server.
      copyAssets: mode !== 'test',
      // Renderer manualChunks placed Vite's preload helper inside the three.js
      // chunk, forcing the 3D viewer into startup. Dynamic imports already
      // split each renderer into its own chunk.
      chunkStrategy: 'none',
    }),
  ],
  define: {
    __KCODER_STUDIO_APP_VERSION__: JSON.stringify(packageJson.version ?? '0.0.0'),
    __KCODER_STUDIO_BUILD_COMMIT__: JSON.stringify(buildIdentity.commit),
    __KCODER_STUDIO_BUILD_DIRTY__: JSON.stringify(buildIdentity.dirty),
  },
  build: {
    // File-viewer renderers are split into dedicated chunks; the desktop shell
    // runs independently of the isolated document preview.
    chunkSizeWarningLimit: 5_000,
    rolldownOptions: {
      input: {
        index: workbenchEntry,
        'external-file-preview': documentPreviewEntry,
      },
      output: {
        codeSplitting: {
          groups: [
            { name: 'ui-icons', test: /[\\/]lucide-react[\\/]/, tags: ['$initial'] },
            {
              name: initialChunkName,
              tags: ['$initial'],
              // The boot graph is a closed dependency set, so this cannot create
              // a cycle back to the workbench or pull its theme restore into it.
              includeDependenciesRecursively: false,
            },
          ],
        },
      },
    },
  },
  server: {
    host: '0.0.0.0',
    // Middleware mode broadcasts HTML reloads; test fixtures are separate entrypoints.
    watch: { ignored: ['**/e2e/**', '**/test-results/**', '**/coverage/**'] },
    fs: {
      // Expose only the public channel descriptor, never the SDK/credential implementation.
      allow: [__dirname, path.resolve(__dirname, '../shared'),
        path.resolve(__dirname, '../../kcoder-channel-host/src/channel-platforms.json')],
    },
    proxy: {
      ...(backendProxyTarget && {
        '/api': { target: backendProxyTarget, changeOrigin: true, ws: true },
      }),
      ...(socketProxyTarget && {
        '/socket.io': { target: socketProxyTarget, changeOrigin: true, ws: true },
      }),
    },
  },
  resolve: {
    // Renderer dependencies may resolve through different workspace links.
    // React and its renderer must share one dispatcher in the built app.
    dedupe: ['react', 'react-dom'],
    alias: {
      '@xmldom/xmldom': path.resolve(__dirname, './src/lib/browser-dom-parser.ts'),
      '@': path.resolve(__dirname, './src'),
      '@wecode': path.resolve(__dirname, './wecode'),
      '@extensions': extensionsDir,
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: './src/test/setup.ts',
    globals: true,
    // Keep local and pre-push runs below the resource-contention point where
    // jsdom-heavy files begin timing out nondeterministically.
    maxWorkers: 4,
    exclude: [...configDefaults.exclude, 'e2e/**', 'test-results/**'],
    coverage: {
      provider: 'istanbul',
      reporter: ['text', 'json', 'lcov'],
      reportsDirectory: './coverage',
    },
  },
}))
