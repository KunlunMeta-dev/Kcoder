import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { startRelay } from '../../../kcoder-relay/src/server.mjs';
import { startClient } from '../../../kcoder-relay/src/client.mjs';
import { isolatedGatewayAuthority } from '../../../kcoder-relay/src/gateway-origin.mjs';
import { startGateway } from '../../e2e/harness/gateway.mjs';
import { repoRoot, runIntegration } from '../../e2e/harness/run-context.mjs';

// Real route selection, proof signatures, Relay, Gateway, RPC and Native bytes.
// Only transport faults and the unavailable Expo/P2P platform bindings are controlled.
await runIntegration(import.meta.url, {
  testId: 'mobile-attachment-route-proof', tier: 'model-independent',
  retainSuccessEvidence: true, retainSuccessLogs: true,
  modelPolicy: 'No model requests; real Mobile RPC, attachment bytes and signed HTTP proofs; Node crypto replaces Expo bindings, existing grant skips refresh, P2P disabled; no APK or browser UI claim',
}, async run => {
  const address = Object.values(networkInterfaces()).flat().find(value => value?.family === 'IPv4' && !value.internal)?.address;
  assert.ok(address, 'a non-loopback address is required by the advertised-route contract');
  const fixtureId = `attachment-${randomBytes(5).toString('hex')}`;
  const secret = randomBytes(32).toString('hex'), gatewaySecret = randomBytes(32).toString('hex');
  const pairingToken = randomBytes(32).toString('hex');
  run.registerSecret(secret); run.registerSecret(gatewaySecret); run.registerSecret(pairingToken);
  const observations = [], sockets = new Set();
  let relay, relayHost, fault = null;
  const front = createServer((incoming, outgoing) => {
    const proof = incoming.url.includes('/api/mobile/connection-proof?');
    if (proof) {
      observations.push({ kind: 'proof', fault, at: Date.now() });
      const selected = fault; fault = null;
      if (selected === 'reset') { incoming.socket.destroy(); return; }
      if (selected === '503' || selected === '403') { outgoing.writeHead(Number(selected)); outgoing.end(); return; }
      if (selected === 'timeout') {
        const timer = setTimeout(() => { if (!outgoing.destroyed) { outgoing.writeHead(503); outgoing.end(); } }, 6000);
        outgoing.once('close', () => clearTimeout(timer)); return;
      }
    }
    const upstream = request({ host: '127.0.0.1', port: relay.proxyPort, path: incoming.url,
      method: incoming.method, headers: { ...incoming.headers, host: relayHost }, agent: false }, response => {
      outgoing.writeHead(response.statusCode, response.headers); response.pipe(outgoing);
    });
    upstream.on('error', () => outgoing.destroy());
    incoming.on('aborted', () => upstream.destroy());
    outgoing.on('close', () => upstream.destroy());
    incoming.pipe(upstream);
  });
  front.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  front.on('upgrade', (incoming, socket, head) => {
    const upstream = connect(relay.proxyPort, '127.0.0.1');
    sockets.add(upstream); upstream.once('close', () => sockets.delete(upstream));
    const close = () => { socket.destroy(); upstream.destroy(); };
    socket.on('error', close); upstream.on('error', close);
    socket.once('close', close); upstream.once('close', close);
    upstream.once('connect', () => {
      const headers = { ...incoming.headers, host: relayHost };
      upstream.write(`${incoming.method} ${incoming.url} HTTP/1.1\r\n${Object.entries(headers).map(([key, value]) => `${key}: ${value}\r\n`).join('')}\r\n`);
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
  });
  front.listen(0, '0.0.0.0'); await once(front, 'listening');
  run.registerPort('attachment-public-front', front.address().port);
  run.addCleanup('close attachment public front', async () => {
    for (const socket of sockets) socket.destroy();
    front.closeAllConnections(); await new Promise(resolveClose => front.close(resolveClose));
  });
  const baseUrl = `http://${address}:${front.address().port}/g/${fixtureId}`;
  relayHost = isolatedGatewayAuthority(`relay.test:${front.address().port}`, fixtureId);
  const workspace = run.pathInState('workspace'); await mkdir(workspace);
  const binary = process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/worktree/dev/target/debug/kcoder');
  const settingsFile = await run.writeStateJson('config/settings.json', {});
  const serversFile = await run.writeStateJson('servers.json', [{ id: 'local', label: 'Owned attachment target',
    transport: 'local', command: binary, workspace, settingsFile }]);
  const gateway = await startGateway(run, { auth: true, workspace, serversFile, kcoderBin: binary,
    env: { KCODER_CONFIG_DIR: resolve(settingsFile, '..'), KCODER_STUDIO_PUBLIC_ACCESS_URL: baseUrl,
      KCODER_STUDIO_PUBLIC_ORIGINS: `${new URL(baseUrl).origin},http://${relayHost}`,
      KCODER_STUDIO_RELAY_SECRET: gatewaySecret, KCODER_STUDIO_MOBILE_PAIRING_TOKEN: pairingToken,
      KCODER_STUDIO_P2P: '0' } });
  relay = await startRelay({ gateways: [{ id: fixtureId, secret, gatewaySecret, maxBytesPerWindow: 64 * 1024 * 1024 }],
    sharedHosts: [`relay.test:${front.address().port}`], controlPort: 0, proxyPort: 0 });
  run.addCleanup('close isolated relay', () => relay.close());
  let online;
  const connected = new Promise(resolveOnline => { online = resolveOnline; });
  const client = startClient({ url: `http://127.0.0.1:${relay.controlPort}`, gateway: gateway.baseUrl,
    gatewayId: fixtureId, secret, allowInsecure: true, onOnline: online });
  run.addCleanup('close owned reverse client', () => client.close()); await connected;
  const paired = await fetch(`${baseUrl}/api/mobile/session`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: pairingToken,
      durableDeviceAuthorization: true, deviceLabel: 'attachment-route-probe', requestInitialServers: false }),
    signal: AbortSignal.timeout(15000) });
  assert.equal(paired.status, 200, 'real pairing through Relay');
  const grant = await paired.json();
  for (const key of ['accessToken', 'refreshToken', 'rpcToken']) if (grant[key]) run.registerSecret(grant[key]);
  assert.ok(grant.connectionRoutes, 'actual Gateway supplies the signed-route descriptor');
  const mobileRoot = resolve(repoRoot, 'apps/kcoder-studio/mobile');
  const require = createRequire(resolve(mobileRoot, 'package.json'));
  const { build } = require('esbuild');
  const output = run.pathInState('compiled-mobile-probe.mjs');
  await build({ stdin: { contents: `export {resolveGatewayRoute,invalidateGatewayRoute} from './src/gateway/connection-routes';
export {GatewayRpcClient} from './src/gateway/rpc';
export {uploadStagedAttachment} from './src/components/attachment-upload';`, resolveDir: mobileRoot, loader: 'ts' },
    outfile: output, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent',
    plugins: [{ name: 'owned-node-platform', setup(builder) {
      const shims = {
        'react-native': `export const Platform={OS:'android'};`,
        'expo-crypto': `import {createHash,randomBytes} from 'node:crypto'; export const CryptoDigestAlgorithm={SHA256:'SHA-256'}; export const digest=async(a,b)=>createHash('sha256').update(b).digest(); export const getRandomBytes=n=>new Uint8Array(randomBytes(n));`,
        '@/i18n': `export const t=x=>x;`,
        '@/runtime/mobile-client-version': `export const getMobileClientVersion=()=>({value:'attachment-route-fixture'});`,
        './http': `export const ensureGatewayAuthorization=async()=>{};`,
        './runtime-activity-events': `export const notifyRuntimeActivity=()=>{};`,
        './peer-transport': `export const tryCreatePeerTransport=async()=>undefined; export const isPeerTransportUrl=()=>false; export const isPeerTransportAlive=()=>false; export const releasePeerTransports=()=>{}; export const invalidatePeerTransport=()=>{}; export const createPeerSocket=()=>{throw Error('P2P disabled for this fixture')};`,
      };
      builder.onResolve({ filter: /^(react-native|expo-crypto|@\/i18n|@\/runtime\/mobile-client-version|\.\/(peer-transport|http|runtime-activity-events))$/ }, args => ({ path: args.path, namespace: 'owned-platform' }));
      builder.onLoad({ filter: /.*/, namespace: 'owned-platform' }, args => ({ contents: shims[args.path], loader: 'js' }));
    } }] });
  const mobile = await import(pathToFileURL(output).href);
  const previousHttpFlags = [process.env.KCODER_STUDIO_ALLOW_HTTP, process.env.EXPO_PUBLIC_KCODER_STUDIO_ALLOW_HTTP];
  process.env.KCODER_STUDIO_ALLOW_HTTP = '1'; process.env.EXPO_PUBLIC_KCODER_STUDIO_ALLOW_HTTP = '1';
  run.addCleanup('restore owned HTTP development flags', () => {
    for (const [index, key] of ['KCODER_STUDIO_ALLOW_HTTP', 'EXPO_PUBLIC_KCODER_STUDIO_ALLOW_HTTP'].entries()) {
      if (previousHttpFlags[index] === undefined) delete process.env[key]; else process.env[key] = previousHttpFlags[index];
    }
  });
  const profile = { id: fixtureId, label: 'owned probe', baseUrl, ...grant };
  const previousWebSocket = globalThis.WebSocket;
  const NodeSocket = require('ws');
  globalThis.WebSocket = class extends NodeSocket {
    constructor(url, protocols, options) { super(url, protocols ?? undefined, options); }
  };
  run.addCleanup('restore Node WebSocket binding', () => { globalThis.WebSocket = previousWebSocket; });
  const server = { id: 'local', runtime: 'kcoder', transport: 'local', label: 'Owned target' };
  const bytes = Buffer.from('print("attachment proof and retry")\n');
  let uploads = 0;
  async function upload(buffer = bytes) {
    const rpc = await mobile.GatewayRpcClient.connect(profile, server);
    try {
      const path = await mobile.uploadStagedAttachment((method, params, timeout) => {
        if (method.startsWith('attachment/')) { uploads++; observations.push({ kind: method, at: Date.now() }); }
        return rpc.request(method, params, timeout);
      }, 'testcurses.py', buffer.length, async (offset, length) => buffer.subarray(offset, offset + length).toString('base64'));
      assert.deepEqual(await readFile(path), buffer, 'real Native file bytes match');
      await rpc.request('attachment/delete', { path });
      return { bytes: buffer.length, sha256: createHash('sha256').update(buffer).digest('hex') };
    } finally { await rpc.closeAndWait(); }
  }
  const results = [];
  for (let index = 0; index < 10; index++) {
    mobile.invalidateGatewayRoute(profile);
    results.push({ kind: 'healthy-upload', index, ...await upload() });
  }
  results.push({ kind: 'healthy-chunked-upload', ...await upload(Buffer.alloc(2 * 1024 * 1024, 37)) });
  for (const kind of ['reset', '503', 'timeout']) {
    mobile.invalidateGatewayRoute(profile); fault = kind;
    const beforeUploads = uploads, beforeProofs = observations.filter(value => value.kind === 'proof').length;
    const started = Date.now();
    const receipt = await upload();
    const recovered = { kind, ms: Date.now() - started,
      proofRequests: observations.filter(value => value.kind === 'proof').length - beforeProofs,
      dispatchedAttachmentRequests: uploads - beforeUploads, receipt };
    assert.equal(recovered.proofRequests, 2, 'one transient proof failure is retried before uploading');
    assert.equal(recovered.dispatchedAttachmentRequests, 1, 'recovery cannot duplicate an attachment write');
    results.push(recovered);
  }
  mobile.invalidateGatewayRoute(profile); fault = '403';
  const beforeDeniedUpload = uploads, beforeDeniedProofs = observations.filter(value => value.kind === 'proof').length;
  await assert.rejects(upload(), error => error.failure === 'http' && error.status === 403);
  assert.equal(uploads, beforeDeniedUpload, 'a refused route cannot dispatch an attachment write');
  assert.equal(observations.filter(value => value.kind === 'proof').length - beforeDeniedProofs, 1,
    'authorization refusals are not retried');
  results.push({ kind: '403', proofRequests: 1, dispatchedAttachmentRequests: 0 });
  const live = await mobile.GatewayRpcClient.connect(profile, server);
  try {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolveClosed => setTimeout(resolveClosed, 100));
    const beforeProofs = observations.filter(value => value.kind === 'proof').length;
    const beforeUploads = uploads, started = Date.now();
    const receipt = await upload();
    assert.equal(observations.filter(value => value.kind === 'proof').length - beforeProofs, 1,
      'recovery verifies the last public route instead of refusing during cooldown');
    assert.equal(uploads - beforeUploads, 1);
    results.push({ kind: 'socket-close-cooldown', proofRequests: 1, ms: Date.now() - started,
      dispatchedAttachmentRequests: 1, receipt });
  } finally { await live.closeAndWait(); }
  mobile.invalidateGatewayRoute(profile);
  await run.writeArtifactJson('attachment-proof-results.json', { results, observations,
    boundaries: ['faults explicitly injected', 'real Native bytes', 'loopback Relay transport', 'no production restart', 'not user APK incident attribution'] });
  console.log(JSON.stringify(results));
  return { healthyUploads: 11, automaticConnectionRecoveries: 4, authorizationRefusals: 1 };
});
