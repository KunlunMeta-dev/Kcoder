import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const knownRevision = bytes => 'sha256:' + digest(bytes);

function result(reply) {
  assert.ok(!reply.error);
  return reply.result;
}
function denial(reply, expected) {
  assert.ok(reply.error && !reply.result);
  if (expected) assert.match(reply.error.message, expected);
}

export async function verifyWorkspaceAclRevocation({ ordinary, management, workspace, applyAcl, observeStage = () => {} }) {
  const filename = '中文文档.txt';
  const folder = join(workspace, 'acl-boundary');
  const path = join(folder, filename);
  await mkdir(folder);
  const original = Buffer.from('同名文档原稿\r\n');
  const changed = Buffer.from('同名路径的外部修订 😀\r\n');
  const saved = Buffer.from('权限恢复后保存的版本。\r\n');
  await writeFile(path, original, { flag: 'wx' });
  assert.equal(result(await ordinary('runtime.workspaces.open', { workspacePath: workspace })).accepted, true);
  const open = () => ordinary('device/execute', {
    command_key: 'workspace_read_text_file', path: folder, args: [filename],
  });
  const save = (previous, text) => ordinary('device/execute', {
    command_key: 'workspace_write_text_file', path: folder, args: [filename, previous], stdin: text,
  });
  const exactRead = async bytes => {
    const response = result(await open());
    assert.equal(response.success, true);
    assert.equal(response.stdout.content, bytes.toString('utf8'));
    assert.equal(response.stdout.revision, knownRevision(bytes));
    return response.stdout.revision;
  };
  observeStage('initial-read');
  const previous = await exactRead(original);
  const temporary = join(folder, 'revision.tmp');
  await writeFile(temporary, changed, { flag: 'wx' });
  await rename(temporary, path);
  observeStage('replaced-same-name');
  denial(await save(previous, '不得覆盖已经替换的同名文件。'), /changed on disk/);
  const newRevision = await exactRead(changed);

  try {
    await applyAcl('deny-write', filename);
    await assert.rejects(writeFile(path, 'unexpected'), error => ['EACCES', 'EPERM'].includes(error.code));
    await assert.rejects(writeFile(join(folder, 'unexpected-probe.txt'), 'unexpected', { flag: 'wx' }),
      error => ['EACCES', 'EPERM'].includes(error.code));
    observeStage('write-denial-observed');
    assert.equal(await exactRead(changed), newRevision);
    denial(await save(newRevision, '不得越过系统 ACL。'));
    observeStage('native-write-denial-observed');
    assert.deepEqual(await readFile(path), changed);
  } finally {
    await applyAcl('restore', filename);
  }

  observeStage('write-rights-restored');
  const written = result(await save(newRevision, saved.toString('utf8')));
  assert.equal(written.success, true);
  assert.equal(written.stdout.revision, knownRevision(saved));
  assert.deepEqual(await readFile(path), saved);
  const backup = written.stdout.previous_version_path;
  const boundBackup = relative(workspace, backup);
  assert.ok(boundBackup && !boundBackup.startsWith('..') && !isAbsolute(boundBackup));
  const backupStat = await lstat(backup);
  assert.ok(backupStat.isFile() && !backupStat.isSymbolicLink() && backupStat.nlink === 1);
  assert.deepEqual(await readFile(backup), changed);
  observeStage('previous-version-verified');

  const locator = result(await management('device/execute', {
    command_key: 'workspace_external_file_locate', path,
  })).stdout;
  const preview = revision => management('device/execute', {
    command_key: 'workspace_external_file_read', path: locator.root,
    args: [locator.rootIdentity, locator.relative, 'text', '0'], ...(revision ? { expected_revision: revision } : {}),
  });
  const readable = result(await preview()).stdout;
  assert.deepEqual(Buffer.from(readable.contentBase64, 'base64'), saved);
  try {
    await applyAcl('deny-read', filename);
    await assert.rejects(readFile(path), error => ['EACCES', 'EPERM'].includes(error.code));
    observeStage('os-read-denial-observed');
    denial(await preview(readable.revision), /external_file_unavailable/);
    denial(await open());
  } finally {
    await applyAcl('restore', filename);
  }
  observeStage('read-rights-restored');
  await exactRead(saved);
  const reopened = result(await preview()).stdout;
  assert.deepEqual(Buffer.from(reopened.contentBase64, 'base64'), saved);
  assert.deepEqual(await readFile(backup), changed);
  return {
    sameNameStaleSaveDenied:true, writeAclDeniedBySystem:true, nativeSaveDeniedUnderAcl:true,
    readonlyReadPreserved:true, revokedReadDeniedBySystem:true, priorPreviewRevoked:true,
    permissionRestoreVerified:true, backupRetainsExactPreviousBytes:true,
    activeFileSha256:digest(saved), previousFileSha256:digest(changed),
  };
}
