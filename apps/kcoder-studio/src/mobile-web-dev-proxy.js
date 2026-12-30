import { request as httpRequest } from 'node:http';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { gatewayContentSecurityPolicy } from './gateway-http-policy.mjs';

const mount = '/mobile';
const maxHtmlBytes = 2 * 1024 * 1024;
const metroEndpoints = new Set(['/hot', '/message']);
const metroControlPaths = new Set(['hot', 'message', 'open-editor', 'symbolicate', 'inspector', 'json', 'debugger-ui']);
const appPaths = new Set(['/', '/connect', '/welcome', '/host-details', '/new', '/open-project', '/pair-scan',
  '/server-editor', '/sessions', '/settings', '/settings-about', '/settings-appearance', '/settings-connections',
  '/settings-diagnostics', '/settings-section', '/settings-terminal', '/+not-found']);
const knownAppPath = path => appPaths.has(path.replace(/\/$/, '') || '/')
  || /^\/h\/[^/]+(?:\/inbox|\/new|\/task\/[^/]+\/[^/]+)?\/?$/.test(path);
const isAppPath = path => knownAppPath(path) || (!metroControlPaths.has(path.split('/')[1])
  && !/^\/(?:assets|src|_expo)(?:\/|$)/.test(path) && !/\.[^/]+$/.test(path));
const assetExtension = /\.(?:css|png|jpe?g|gif|webp|avif|svg|ico|ttf|otf|woff2?|mp[34]|wav|ogg|webm|m4a|aac|json|wasm)$/i;

function metroAssetQuery(url, path) {
  if (path !== '/assets/') return null;
  const value = url.searchParams.get('unstable_path');
  if (!value || /[\\\0%]/.test(value)) return null;
  const normalized = posix.normalize(value);
  if (!assetExtension.test(normalized) ||
      !(normalized.startsWith('assets/') || normalized.startsWith('../shared/assets/'))) return null;
  return normalized;
}

function send(response, status, headers = {}) {
  response.writeHead(status, { 'cache-control': 'no-store', ...headers });
  response.end();
}

export function createMobileWebDevProxy({ port, rendererMode, publicAccessUrl, allowedOrigin, contentSecurityPolicy = gatewayContentSecurityPolicy({}) }) {
  if (port === undefined) return null;
  if (rendererMode !== 'vite' || !/^\d{4,5}$/.test(port) || Number(port) < 1024 || Number(port) > 65535) {
    throw new Error('KCODER_STUDIO_MOBILE_DEV_PORT requires Vite mode and a valid loopback port');
  }
  const upstream = { hostname: '127.0.0.1', port: Number(port), agent: false };
  const base = `${publicAccessUrl?.pathname || ''}${mount}`;
  const matches = pathname => pathname === mount || pathname.startsWith(`${mount}/`);
  const isUpgrade = pathname => matches(pathname) && metroEndpoints.has(pathname.slice(mount.length));
  const isPublicHost = request => !publicAccessUrl || request.headers.host === publicAccessUrl.host;

  async function handle(request, response, url) {
    if (!['GET', 'HEAD'].includes(request.method)) { send(response, 405, { allow: 'GET, HEAD' }); return; }
    if (request.headers.origin && !allowedOrigin(request.headers.origin, request.headers.host)) {
      send(response, 403);
      return;
    }
    const path = url.pathname.slice(mount.length);
    if (!isPublicHost(request) || path === '') {
      const location = `${isPublicHost(request) ? '' : publicAccessUrl.origin}${base}${path || '/'}${url.search}`;
      send(response, 307, { location });
      return;
    }
    // Keep Metro's editor, debugger and control HTTP endpoints off the Gateway.
    const navigation = isAppPath(path);
    const resource = /^\/(?:favicon\.ico$|assets\/|src\/entry(?:\.ts)?\.(?:bundle|map)$)/.test(path);
    if (!(navigation || resource) || /%2f|%5c|\\/i.test(path)) {
      send(response, 404);
      return;
    }
    await new Promise(resolve => {
      const upstreamPath = navigation && !knownAppPath(path) ? '/+not-found' : path;
      const proxy = httpRequest({ ...upstream, path: `${upstreamPath}${url.search}`, method: request.method,
        headers: { accept: request.headers.accept || '*/*', 'accept-encoding': 'identity' } });
      const fail = () => {
        if (response.headersSent) response.destroy();
        else send(response, 502);
        resolve();
      };
      // The first preview navigation can compile both the server and web graphs.
      proxy.setTimeout(180_000, () => proxy.destroy());
      proxy.once('error', fail);
      response.once('close', () => { proxy.destroy(); resolve(); });
      proxy.once('response', async incoming => {
        try {
          const contentType = incoming.headers['content-type'] || 'application/octet-stream';
          const headers = { 'content-type': contentType, 'cache-control': 'no-store',
            'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
          if (incoming.statusCode >= 300 && incoming.statusCode < 400) {
            incoming.destroy();
            fail();
            return;
          }
          if (request.method === 'HEAD' || !contentType.startsWith('text/html')) {
            incoming.once('error', fail);
            response.writeHead(incoming.statusCode, headers);
            incoming.pipe(response);
            return;
          }
          const chunks = [];
          let size = 0;
          for await (const chunk of incoming) {
            size += chunk.length;
            if (size > maxHtmlBytes) throw new Error('Metro HTML exceeds preview limit');
            chunks.push(chunk);
          }
          // Expo emits both script and preload paths relative to the origin root.
          const html = Buffer.concat(chunks, size).toString('utf8')
            .replace(/(<(?:script|link)\b[^>]*\b(?:src|href)=["'])(\/(?:src\/entry(?:\.ts)?\.bundle\b|assets\/))/g, `$1${base}$2`);
          const hashes = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
            .filter(([, attributes, text]) => !/\bsrc\s*=/i.test(attributes) && text.trim())
            .map(([, , text]) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`);
          response.writeHead(incoming.statusCode, {
            ...headers, 'content-security-policy': contentSecurityPolicy.replace(/script-src[^;]*/, `script-src 'self' 'unsafe-eval' ${hashes.join(' ')}`),
          });
          response.end(html);
        } catch {
          fail();
        }
      });
      proxy.end();
    });
  }

  async function handlePublic(request, response, url) {
    if (!matches(url.pathname) || !['GET', 'HEAD'].includes(request.method)) return false;
    const path = url.pathname.slice(mount.length);
    let decoded;
    try { decoded = decodeURIComponent(path); } catch { return false; }
    if (/\\|%[a-f\d]{2}|\0/i.test(decoded) || decoded.split('/').some(part => part === '.' || part === '..')) return false;
    const navigation = isAppPath(path);
    const bundle = /^\/src\/entry(?:\.ts)?\.bundle$/.test(path);
    const queryAsset = metroAssetQuery(url, path);
    const asset = path === '/favicon.ico' || (path.startsWith('/assets/') && assetExtension.test(path)) || queryAsset !== null;
    if (!navigation && !bundle && !asset) return false;
    const publicUrl = new URL(url);
    if (bundle) {
      // Public bundle reads cannot select a server graph or a different source root.
      publicUrl.search = new URLSearchParams({ platform: 'web', dev: 'true', hot: 'false',
        'transform.asyncRoutes': 'true', 'transform.baseUrl': base, 'transform.routerRoot': 'src/app' }).toString();
    } else if (asset) publicUrl.search = new URLSearchParams({ platform: 'web', ...(queryAsset ? { unstable_path: queryAsset } : {}) }).toString();
    else {
      // Legacy query credentials belong to the browser, never to Metro's SSR request.
      for (const key of [...publicUrl.searchParams.keys()])
        if (/^(?:token|access_token|refresh_token|accessToken|refreshToken|code)$/i.test(key)) publicUrl.searchParams.delete(key);
    }
    await handle(request, response, publicUrl);
    return true;
  }

  function upgrade(request, socket, head, url) {
    if (!isPublicHost(request) || request.method !== 'GET' || request.headers.upgrade?.toLowerCase() !== 'websocket') {
      socket.destroy();
      return;
    }
    const headers = { connection: 'Upgrade', upgrade: 'websocket' };
    for (const key of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol']) {
      if (request.headers[key] !== undefined) headers[key] = request.headers[key];
    }
    const proxy = httpRequest({ ...upstream, path: url.pathname.slice(mount.length), headers });
    socket.once('close', () => proxy.destroy());
    proxy.once('error', () => socket.destroy());
    proxy.once('response', incoming => { incoming.destroy(); socket.destroy(); });
    proxy.setTimeout(10_000, () => proxy.destroy());
    proxy.once('upgrade', (incoming, metroSocket, metroHead) => {
      if (socket.destroyed) { metroSocket.destroy(); return; }
      metroSocket.setTimeout(0);
      metroSocket.on('error', () => socket.destroy());
      metroSocket.once('close', () => socket.destroy());
      socket.once('close', () => metroSocket.destroy());
      const handshake = ['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: websocket'];
      for (const key of ['sec-websocket-accept', 'sec-websocket-extensions', 'sec-websocket-protocol']) {
        if (incoming.headers[key] !== undefined) handshake.push(`${key}: ${incoming.headers[key]}`);
      }
      socket.write(handshake.concat('', '').join('\r\n'));
      if (metroHead.length) socket.write(metroHead);
      if (head.length) metroSocket.write(head);
      socket.pipe(metroSocket).pipe(socket);
    });
    proxy.end();
  }

  return { matches, isUpgrade, handle, handlePublic, upgrade };
}
