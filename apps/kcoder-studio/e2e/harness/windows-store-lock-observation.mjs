import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { win32 } from 'node:path';

/** Diagnose only this failed fixture's compatibility mutex; never authorize storage. */
export async function observeWindowsStoreLock(context, dataDirectory) {
  const root = win32.resolve(context.stateDir);
  const directory = win32.resolve(dataDirectory, 'mobile-device-auth');
  assert.ok(directory.toLowerCase().startsWith(root.toLowerCase() + '\\'), 'Store observation escaped its owner');
  const info = await lstat(directory, { bigint: true });
  assert.ok(info.isDirectory() && !info.isSymbolicLink(), 'Unsafe fixture store directory');
  // This is a diagnostic prediction from Node metadata, not the private guard's
  // held identity. The guard remains the authority and no failed operation is retried.
  const volume = BigInt.asUintN(32, info.dev).toString(16).toUpperCase().padStart(8, '0');
  const file = BigInt.asUintN(64, info.ino).toString(16).toUpperCase().padStart(16, '0');
  const digest = createHash('sha256').update(`windows-volume-file:${volume}:${file}`).digest();
  const predictedLockPort = 49152 + digest.readUInt32BE(0) % 16384;
  const result = await new Promise(resolve => {
    const socket = createServer(peer => peer.destroy());
    socket.once('error', error => {
      socket.close(() => resolve({ bindAvailable: false, bindError: error.code ?? 'UNKNOWN' }));
    });
    socket.listen({ host: '127.0.0.1', port: predictedLockPort, exclusive: true }, () => {
      socket.close(error => resolve({ bindAvailable: !error, bindError: error?.code ?? null }));
    });
  });
  return { diagnosticOnly: true, predictedLockPort, ...result };
}
