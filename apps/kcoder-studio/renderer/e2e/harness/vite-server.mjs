import { createServer as createHttpServer } from 'node:http'
import { cp, mkdir } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer as createViteServer } from 'vite'

const publicDir = process.env.KCODER_STUDIO_E2E_VITE_PUBLIC_DIR
if (!publicDir || !isAbsolute(publicDir)) {
  throw new Error('KCODER_STUDIO_E2E_VITE_PUBLIC_DIR must be an absolute run-owned path')
}
await mkdir(publicDir, { recursive: true, mode: 0o700 })
await cp(new URL('../../public', import.meta.url), publicDir, { recursive: true })
const server = createHttpServer()
const vite = await createViteServer({
  configFile: fileURLToPath(new URL('../../vite.config.ts', import.meta.url)),
  mode: 'e2e',
  appType: 'spa',
  publicDir,
  cacheDir: resolve(publicDir, '../vite-cache'),
  // Some plugins copy build assets from closeBundle even in middleware mode.
  build: { outDir: resolve(publicDir, '../vite-dist') },
  // Watch source changes without reloading fixtures when another command builds production files.
  server: {
    middlewareMode: true,
    watch: { ignored: ['**/vite-public/**', '**/dist/**'] },
    hmr: { server },
  },
})

server.on('request', vite.middlewares)
await new Promise((resolveListen, reject) => {
  server.once('error', reject)
  server.listen(0, '127.0.0.1', resolveListen)
})
const address = server.address()
if (!address || typeof address === 'string') throw new Error('Vite E2E address unavailable')
console.log(
  JSON.stringify({ event: 'READY', service: 'vite', host: '127.0.0.1', port: address.port })
)

let closing = false
async function shutdown() {
  if (closing) return
  closing = true
  await new Promise(resolveClose => server.close(resolveClose))
  await vite.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
