import { randomUUID } from 'node:crypto';
import { loadStorageNative } from '../src/storage-lease.mjs';

const previewFailures = new Set([
  'external_file_invalid_path', 'external_file_not_local', 'external_file_changed',
  'external_file_too_large', 'external_file_invalid_utf8', 'external_file_unavailable',
  'external_file_read_only', 'external_file_save_unknown',
]);

/** Called only with a file-open argument already owned by the desktop process. */
export async function readLocalFile(path, kind) {
  try {
    const native = await loadStorageNative();
    if (typeof native.readWindowsPreview !== 'function') throw new Error('external_file_unavailable');
    return await native.readWindowsPreview(path, kind);
  } catch (error) {
    throw new Error(previewFailures.has(error?.code) ? error.code : 'external_file_unavailable');
  }
}

/** The caller owns the live editor and its original host-held revision. */
export async function saveLocalFile(path, revision, content) {
  const native = await loadStorageNative();
  if (typeof native.saveWindowsPreview !== 'function') throw new Error('external_file_read_only');
  try {
    return await native.saveWindowsPreview(path, revision, content, randomUUID().replaceAll('-', ''));
  } catch (error) {
    throw new Error(previewFailures.has(error?.code) ? error.code : 'external_file_save_unknown');
  }
}
