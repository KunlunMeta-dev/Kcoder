import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { requireExecutable, waitFor } from './run-context.mjs';
import { WINDOWS_MANAGED_PAC_HOST, windowsManagedPacPayload } from './windows-managed-pac-fixture.mjs';

/** Create certificate inputs solely in this owned test state without touching a trust store. */
export async function prepareWindowsManagedPacCertificates(context) {
  assert.ok(['linux', 'win32'].includes(process.platform), 'Owned certificate generation requires Linux or Windows');
  const fixtureId = randomUUID();
  const directory = await mkdtemp(context.pathInState('pac-'));
  const path = name => join(directory, name);
  const caPath = path('ca.pem'), caKeyPath = path('ca-key.pem'), keyPath = path('leaf-key.pem'), certificatePath = path('leaf.pem');
  const defaultOpenSsl = process.platform === 'win32'
    ? join(process.env.ProgramFiles || 'C:\\Program Files', 'OpenSSL', 'bin', 'openssl.exe')
    : '/usr/bin/openssl';
  const selectedOpenSsl = process.env.KCODER_E2E_OPENSSL_BIN || defaultOpenSsl;
  assert.ok(isAbsolute(selectedOpenSsl), 'Owned certificate generation requires an absolute OpenSSL executable');
  const openssl = await requireExecutable(selectedOpenSsl, 'OpenSSL for private managed PAC input');
  const configPath = path('openssl.cnf');
  await writeFile(configPath, '[req]\ndistinguished_name=owned_subject\n[owned_subject]\n', { flag: 'wx' });
  // Relative inputs in a short, run-owned directory work with Windows OpenSSL
  // builds that still open certificate files using legacy path limits.
  const env = context.isolatedEnvironment({ OPENSSL_CONF: 'openssl.cnf' });
  const command = async (label, args) => {
    const child = context.spawnOwned(`${label}-${fixtureId}`, openssl, args, { cwd: directory, env });
    await waitFor(() => child.exitCode !== null ? { code: child.exitCode } : null, 15000, label, 30, context.abortSignal);
    assert.equal(child.exitCode, 0, 'Owned fixture certificate generation must succeed');
  };
  await command('managed-pac-ca', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=KCoder owned managed PAC CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', 'ca-key.pem', '-out', 'ca.pem']);
  await command('managed-pac-leaf', ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${WINDOWS_MANAGED_PAC_HOST}`, '-addext', `subjectAltName=DNS:${WINDOWS_MANAGED_PAC_HOST}`, '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth', '-keyout', 'leaf-key.pem', '-out', 'leaf.csr']);
  for (const key of [caKeyPath, keyPath]) {
    await chmod(key, 0o600);
    for (const line of (await readFile(key, 'utf8')).split(/\r?\n/)) if (line && !line.startsWith('-----')) context.registerSecret(line);
  }
  await command('managed-pac-sign', ['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca-key.pem', '-set_serial', '1', '-days', '1', '-copy_extensions', 'copy', '-out', 'leaf.pem']);
  const payload = windowsManagedPacPayload(fixtureId);
  const htmlArtifact = await context.writeArtifactJson('managed-pac-bing-html.json', payload);
  const caSha256 = createHash('sha256').update(await readFile(caPath)).digest('hex'), certificateSha256 = createHash('sha256').update(await readFile(certificatePath)).digest('hex');
  await context.writeArtifactJson('managed-pac-certificate-identity.json', { fixtureId, tlsHost: WINDOWS_MANAGED_PAC_HOST, caSha256, certificateSha256, privateKeysRetainedInArtifacts: false, certificateStoreWrites: 0 });
  return { fixtureId, caPath, certificatePath, keyPath, caSha256, certificateSha256, htmlArtifact };
}
