import { Buffer } from 'node:buffer';

const MAX_ARGUMENTS = 4096;
const MAX_COMMAND_BYTES = 1024 * 1024;
const MAX_ENCODED_LENGTH = Math.ceil(MAX_COMMAND_BYTES * 4 / 3);

function checkedCommand(argv, cwd) {
  if (!Array.isArray(argv) || !argv.length || argv.length > MAX_ARGUMENTS ||
      typeof cwd !== 'string' || !cwd || cwd.includes('\0')) return null;
  let bytes = Buffer.byteLength(cwd);
  for (const argument of argv) {
    if (typeof argument !== 'string' || argument.includes('\0')) return null;
    bytes += Buffer.byteLength(argument);
    if (bytes > MAX_COMMAND_BYTES) return null;
  }
  return { argv, cwd };
}

export function encodeOpenArguments(argv, cwd) {
  const command = checkedCommand(argv, cwd);
  if (!command) return {};
  const payload = Buffer.from(JSON.stringify(command));
  if (payload.length > MAX_COMMAND_BYTES) return {};
  // Electron 42's POSIX singleton receiver may trim whitespace after a NUL
  // in structured clone data. A single ASCII payload preserves the arguments.
  return { openCommandV1: payload.toString('base64url') };
}

function decodeOpenArguments(encoded) {
  if (typeof encoded !== 'string' || !encoded || encoded.length > MAX_ENCODED_LENGTH ||
      !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const payload = Buffer.from(encoded, 'base64url');
  if (payload.length > MAX_COMMAND_BYTES || payload.toString('base64url') !== encoded) return null;
  try {
    const command = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
    return checkedCommand(command?.argv, command?.cwd);
  } catch {
    return null;
  }
}

export function readOpenArguments(argv, cwd, additionalData) {
  // A running instance may receive the previous envelope after an update.
  return decodeOpenArguments(additionalData?.openCommandV1) ??
    checkedCommand(additionalData?.argv, additionalData?.cwd) ?? { argv, cwd };
}
