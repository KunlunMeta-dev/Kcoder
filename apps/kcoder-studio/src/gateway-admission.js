import { isIP } from 'node:net';

function parseAuthority(authority) {
  if (typeof authority !== 'string' || !authority || /[\s\\/?#@]/.test(authority)) return null;
  try {
    const parsed = new URL(`http://${authority}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
    return parsed;
  } catch {
    return null;
  }
}

function loopbackHostname(hostname) {
  return hostname === 'localhost' || hostname === '[::1]' ||
    (isIP(hostname) === 4 && hostname.startsWith('127.'));
}

function isLoopbackHostHeader(value) {
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(`http://${value}`);
    return !parsed.username && !parsed.password &&
      (parsed.hostname === 'localhost' || parsed.hostname === '[::1]' || /^127\./.test(parsed.hostname));
  } catch {
    return false;
  }
}

export function createGatewayAdmission({ authRequired, publicOrigins, listeningPort, host,
  publicAccess = () => null, trustedTunnelAuthorities = new Set(), retiredAuthorities = new Set() }) {
  const publicAuthority = authority => [...publicOrigins].some(value => new URL(value).host === authority);

  function isAllowedAuthority(authority) {
    const parsed = parseAuthority(authority);
    if (!parsed) return false;
    if (retiredAuthorities.has(authority)) return false;
    if (trustedTunnelAuthorities.has(authority)) return true;
    if (publicAuthority(authority)) return true;
    const directPort = parsed.port ? Number(parsed.port) : 80;
    // An unauthenticated listener must prove the host identity as well as the port.
    // Explicit public origins authorize the exact proxy authority, never unrelated hosts sharing its port.
    if (!authRequired) return loopbackHostname(parsed.hostname) && directPort === listeningPort();
    return directPort === listeningPort() || Boolean(parsed.port && [...publicOrigins].some(value => new URL(value).port === parsed.port));
  }

  function isAllowedOrigin(origin, authority) {
    if (typeof origin !== 'string' || !authority) return false;
    try {
      const parsed = new URL(origin);
      if (!/^https?:$/.test(parsed.protocol) || parsed.origin !== origin || parsed.host !== authority) return false;
      if (retiredAuthorities.has(authority)) return false;
      if (publicAuthority(authority)) return publicOrigins.has(parsed.origin);
      return isAllowedAuthority(authority);
    } catch {
      return false;
    }
  }

  function localTunnelRequest(request) {
    const local = value => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(value);
    return isLoopbackHostHeader(request.headers.host) && local(request.socket.remoteAddress) &&
      local(request.socket.localAddress);
  }

  function localAccessBase() {
    const address = host === '0.0.0.0' ? '127.0.0.1' : ['::', '::1'].includes(host) ? '[::1]' : host;
    return `http://${address}:${listeningPort()}`;
  }

  function requestPublicPrefix(request) {
    const url = publicAccess();
    return url && request.headers.host === url.host ? url.pathname : '';
  }

  function requestCookiePath(request) {
    const prefix = requestPublicPrefix(request);
    return prefix ? `${prefix}/` : '/';
  }

  function prefixedLocation(request, path) {
    const prefix = requestPublicPrefix(request);
    return `${prefix}${path.startsWith('/') ? path : `/${path}`}` || '/';
  }

  return { isAllowedAuthority, isAllowedOrigin, trustedTunnelAuthorities, localTunnelRequest,
    localAccessBase, requestPublicPrefix, requestCookiePath, prefixedLocation };
}
