// Restrict an existing private file through the same descriptor used to read
// it. Never change shared directory modes or follow a second path lookup.
export async function restrictPrivateFile(handle, info) {
  if (process.platform === 'win32') return info;
  if (!info.isFile() || Number(info.nlink) !== 1 || Number(info.uid) !== process.geteuid()) {
    throw new Error('Expected a private file owned by the current account');
  }
  const mode = Number(info.mode);
  if ((mode & 0o077) === 0) return info;
  await handle.chmod(mode & 0o600);
  const current = await handle.stat({ bigint: typeof info.ino === 'bigint' });
  if (current.ino !== info.ino || current.dev !== info.dev || current.uid !== info.uid ||
      current.nlink !== info.nlink || (Number(current.mode) & 0o077) !== 0) {
    throw new Error('Private file permissions could not be confirmed');
  }
  return current;
}
