import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHttpClient } from './local-models/http-client.mjs';
import { checkForStudioUpdate, downloadStudioUpdate } from './studio-update-download.mjs';

const source = { owner: 'studio-example', repo: 'KCoder' };
const currentVersion = '2.0.66';
const bytes = Buffer.from('Fixture installer');
const sha256 = createHash('sha256').update(bytes).digest('hex');
const api = 'https://api.github.com/repos/studio-example/KCoder/releases?per_page=100';
const cdn = 'https://release-assets.githubusercontent.com/github-production-release-asset/test?signature=fixture';

function release(version, fields = {}, assetFields = {}) {
  const name = `KCoder-Studio-Setup-${version}-win-x64.exe`;
  const asset = { name, state: 'uploaded', size: bytes.length, digest: `sha256:${sha256}`,
    browser_download_url: `https://github.com/studio-example/KCoder/releases/download/v${version}/${name}`, ...assetFields };
  return { tag_name: `v${version}`, draft: false, prerelease: false, body: 'Release notes', assets: [asset], ...fields };
}

function response({ status = 200, headers = {}, chunks = [], abort = () => {} } = {}) {
  return { status, headers, body: (async function* () { yield* chunks; })(), abort };
}

function jsonResponse(value) {
  return response({ chunks: [Buffer.from(JSON.stringify(value))] });
}

function client(request) {
  return createHttpClient({ transport: { request } });
}

function check(releases, fields = {}) {
  return checkForStudioUpdate({ ...source, currentVersion, http: client(() => jsonResponse(releases)), ...fields });
}

async function tempDirectory(context) {
  const path = await mkdtemp(join(tmpdir(), 'kcoder-studio-update-test-'));
  context.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('observes only the configured public GitHub feed, without credentials or API redirects', async () => {
  const calls = [];
  const http = client(options => {
    calls.push(options);
    return response({ status: 301, headers: { location: 'https://api.github.com/repos/other/Project/releases' } });
  });
  await assert.rejects(checkForStudioUpdate({ ...source, currentVersion, http }), { code: 'source_unavailable' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, api);
  assert.equal(calls[0].method, 'GET');
  assert.deepEqual(calls[0].headers, { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' });
  for (const override of [{ owner: 'evil/owner' }, { repo: '..' }, { repo: 'KCoder\n' }, { repo: 'P?token=value' }]) {
    await assert.rejects(checkForStudioUpdate({ ...source, ...override, currentVersion, http }), { code: 'source_unavailable' });
  }
  assert.equal(calls.length, 1);
});

test('compares numeric stable versions and matches the exact Windows artifact', async () => {
  const update = await check([
    release('2.0.100', {}, { name: 'kcoder-android.apk' }), release('2.0.67'), release('2.0.99', { draft: true }),
    release('2.0.80', { tag_name: 'studio-v2.0.80' }), release('2.0.99', { prerelease: true }),
    release('2.0.91-beta.1'), release('2.0.090'), release('2.0.68'), release('2.0.9'),
  ]);
  assert.equal(update.currentVersion, '2.0.66');
  assert.equal(update.version, '2.0.68');
  assert.equal(update.body, 'Release notes');
  assert.deepEqual(update.artifact, { name: 'KCoder-Studio-Setup-2.0.68-win-x64.exe',
    url: 'https://github.com/studio-example/KCoder/releases/download/v2.0.68/KCoder-Studio-Setup-2.0.68-win-x64.exe',
    size: bytes.length, sha256 });
  assert.ok(Object.isFrozen(update) && Object.isFrozen(update.artifact));
  assert.equal(await check([release(currentVersion), release('2.0.65'), release('2.0.68', {}, { name: 'setup.exe' })]), null);
  await assert.rejects(check([]), { code: 'source_unavailable' });
  await assert.rejects(check([], { currentVersion: undefined }), { code: 'invalid_release' });
});

test('rejects ambiguous, oversized, misattributed, or unverifiable latest assets', async () => {
  const good = release('2.0.68');
  const asset = good.assets[0];
  const invalid = [
    release('2.0.68', { assets: [asset, { ...asset }] }),
    release('2.0.68', {}, { state: 'new' }),
    release('2.0.68', {}, { digest: null }),
    release('2.0.68', {}, { digest: `sha256:${sha256}\n` }),
    release('2.0.68', {}, { size: 1024 ** 3 + 1 }),
    release('2.0.68', {}, { browser_download_url: `${asset.browser_download_url}?token=fixture` }),
    release('2.0.68', {}, { browser_download_url: 'https://github.com/wrong-repo/KCoder/releases/download/v2.0.68/installer.exe' }),
  ];
  for (const candidate of invalid) {
    await assert.rejects(check([release('2.0.67'), candidate]), { code: 'invalid_release' });
  }
  await assert.rejects(check([good, { ...good }]), { code: 'invalid_release' });
});

test('bounds metadata bytes and reports sanitized network and rate-limit errors', async () => {
  let aborted = false;
  const oversized = client(() => response({ chunks: [Buffer.alloc(8 * 1024 * 1024 + 1)], abort() { aborted = true; } }));
  await assert.rejects(check([], { http: oversized }), { code: 'invalid_release' });
  assert.equal(aborted, true);
  for (const status of [403, 429]) {
    await assert.rejects(check([], { http: client(() => response({ status })) }), { code: 'rate_limit' });
  }
  const http = client(() => { throw new Error('failed to reach https://test.invalid/private?token=secret'); });
  await assert.rejects(check([], { http }), error => error.code === 'network' && !error.message.includes('secret'));
});

test('follows an allowed GitHub asset redirect and verifies ordered bytes before reporting completion', async context => {
  const directory = await tempDirectory(context);
  const update = await check([release('2.0.67')]);
  const calls = [];
  const progress = [];
  const http = client(options => {
    calls.push(options);
    return options.url === update.artifact.url ? response({ status: 302, headers: { location: cdn } }) :
      response({ headers: { 'content-length': String(bytes.length), 'content-encoding': 'identity' },
        chunks: [bytes.subarray(0, 8), bytes.subarray(8)] });
  });
  const path = await downloadStudioUpdate({ ...source, update, directory, http, onProgress: event => progress.push(event) });
  assert.equal(path, join(directory, update.artifact.name));
  assert.deepEqual(await readFile(path), bytes);
  assert.deepEqual(calls.map(({ url }) => url), [update.artifact.url, cdn]);
  assert.ok(calls.every(({ method, headers }) => method === 'GET' && Object.keys(headers).length === 0));
  assert.deepEqual(progress, [{ downloadedBytes: bytes.length, totalBytes: bytes.length }]);
});

test('blocked redirects, truncated or oversized streams, checksum failures and cancellation remove the partial file', async context => {
  const directory = await tempDirectory(context);
  const update = await check([release('2.0.67')]);
  const options = { ...source, directory, update };
  for (const location of [
    'https://untrusted.githubusercontent.com/asset?secret=token', 'http://release-assets.githubusercontent.com/asset',
    'https://objects.githubusercontent.com:8443/asset', 'https://user:password@objects.githubusercontent.com/asset',
  ]) {
    let calls = 0;
    const http = client(() => {
      calls++;
      return response({ status: 302, headers: { location } });
    });
    await assert.rejects(downloadStudioUpdate({ ...options, http }), error =>
      error.code === 'network' && !error.message.includes(new URL(location).hostname));
    assert.equal(calls, 1);
    assert.deepEqual(await readdir(directory), []);
  }

  for (const bad of [
    response({ chunks: [Buffer.alloc(bytes.length)] }),
    response({ chunks: [bytes.subarray(0, 8)] }),
    response({ chunks: [Buffer.alloc(bytes.length + 1)] }),
    response({ headers: { 'content-length': String(bytes.length - 1) }, chunks: [bytes] }),
    response({ headers: { 'content-encoding': 'gzip' }, chunks: [bytes] }),
  ]) {
    await assert.rejects(downloadStudioUpdate({ ...options, http: client(() => bad) }), { code: 'integrity' });
    assert.deepEqual(await readdir(directory), []);
  }
  const controller = new AbortController();
  const http = client(() => ({
    status: 200, headers: {}, abort() {},
    body: (async function* () {
      yield bytes.subarray(0, 8);
      controller.abort('private cancellation cause');
      yield bytes.subarray(8);
    })(),
  }));
  await assert.rejects(downloadStudioUpdate({ ...options, http, signal: controller.signal }), error =>
    error.code === 'cancelled' && !error.message.includes('private'));
  assert.deepEqual(await readdir(directory), []);
});

test('validates the retained asset identity and does not replace or delete an existing file', async context => {
  const directory = await tempDirectory(context);
  const update = await check([release('2.0.67')]);
  let calls = 0;
  const http = client(() => { calls++; return response({ chunks: [bytes] }); });
  const options = { ...source, directory, update, http };
  const path = join(directory, update.artifact.name);
  await writeFile(path, 'previous file');
  await assert.rejects(downloadStudioUpdate(options), { code: 'storage' });
  await assert.rejects(downloadStudioUpdate({ ...options, update: { ...update, version: currentVersion } }), { code: 'invalid_release' });
  await assert.rejects(downloadStudioUpdate({ ...options, update: { ...update, artifact: { ...update.artifact, name: '../peer.exe' } } }),
    { code: 'invalid_release' });
  await assert.rejects(downloadStudioUpdate({ ...options, repo: 'other-repo' }), { code: 'invalid_release' });
  const otherDirectory = await tempDirectory(context);
  await mkdir(join(otherDirectory, update.artifact.name));
  await assert.rejects(downloadStudioUpdate({ ...options, directory: otherDirectory }), { code: 'storage' });
  assert.equal(calls, 0);
  assert.equal(await readFile(path, 'utf8'), 'previous file');
});

test('only a pinned build selects a self-signed versioned installer and validates its download name again', async t => {
  const name = 'KCoder-Studio-Setup-2.0.69-win-x64-649539b52-self-signed.exe';
  const url = 'https://github.com/studio-example/KCoder/releases/download/v2.0.69/' + name;
  const proof = 'A'.repeat(512);
  const marker = `<!-- kcoder-update-v1 ${proof} -->`;
  const entry = release('2.0.69', { body: 'Notes\n' + marker }, { name, browser_download_url: url });
  const signerSha256 = 'ab'.repeat(32);
  await assert.rejects(check([entry]), { code: 'source_unavailable' });
  const update = await check([entry], { signerSha256 });
  assert.equal(update.proof, proof);
  assert.equal(update.body, 'Notes');
  await assert.rejects(check([{ ...entry, body: marker + marker }], { signerSha256 }), { code: 'invalid_release' });
  assert.equal(update.artifact.name, name);
  const directory = await tempDirectory(t);
  const http = client(() => response({ chunks: [bytes] }));
  await assert.rejects(downloadStudioUpdate({ ...source, update, directory, http }), { code: 'invalid_release' });
  const file = await downloadStudioUpdate({ ...source, signerSha256, update, directory, http });
  assert.deepEqual(await readFile(file), bytes);
  entry.assets.push(release('2.0.69').assets[0]);
  await assert.rejects(check([entry], { signerSha256 }), { code: 'invalid_release' });
});
