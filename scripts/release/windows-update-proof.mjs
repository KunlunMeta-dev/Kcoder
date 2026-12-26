// Build-only detached proof. The private key never enters the packaged app.
import { createHash, createPrivateKey, sign, X509Certificate } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';

function extractIdentity(signing, flag) {
  const result = spawnSync('openssl', ['pkcs12', '-in', signing.certificateFile, '-passin', 'stdin', ...flag],
    { input: signing.password + '\n', timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true });
  if (result.status !== 0) throw new Error('Could not read the update signing identity with OpenSSL.');
  return result.stdout;
}

export async function writeUpdateProof(installer, version, signing, expected) {
  if (!signing.enabled || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) throw new Error('Invalid update proof inputs.');
  const cert = new X509Certificate(extractIdentity(signing, ['-clcerts', '-nokeys']));
  if (createHash('sha256').update(cert.raw).digest('hex') !== expected) throw new Error('Update certificate fingerprint does not match the signing identity.');
  const bytes = extractIdentity(signing, ['-nocerts', '-nodes']);
  let key;
  try { key = createPrivateKey(bytes); } finally { bytes.fill(0); }
  if (key.asymmetricKeyType !== 'rsa' || !cert.checkPrivateKey(key) || key.asymmetricKeyDetails.modulusLength < 2048)
    throw new Error('An RSA signing identity of at least 2048 bits is required for pinned updates.');
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(installer)) digest.update(chunk);
  const message = Buffer.from(`KCoder-Studio-Update-v1|${version}|${digest.digest('hex')}`, 'ascii');
  const proof = sign('sha256', message, key).toString('base64');
  await writeFile(installer + '.update.md', `<!-- kcoder-update-v1 ${proof} -->\n`, { flag: 'wx' });
}
