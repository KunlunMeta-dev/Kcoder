import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function value(reply) {
  assert.ok(!reply.error);
  return reply.result;
}

function rejected(reply, code) {
  assert.ok(reply.error && !reply.result);
  const diagnostic = [reply.error.message, reply.error.data?.code].filter(Boolean).join(' ');
  assert.match(diagnostic, new RegExp(code));
}

export async function verifyDesktopFilePreviewFreshness({ ordinary, management, workspace, otherDirectory }) {
  const filename = '中文预览.md';
  const originalPath = join(workspace, filename);
  const changedPath = join(workspace, '外部改名.md');
  const outsidePath = join(otherDirectory, '外部合成文档.md');
  const before = Buffer.from('# 首次预览\n初始合成内容。\n');
  const after = Buffer.from('# 外部编辑\n这里是独立进程写入的新合成内容。\n');
  await writeFile(originalPath, before, { flag: 'wx' });
  await writeFile(outsidePath, '# 隔离目录的合成材料\n', { flag: 'wx' });
  assert.equal(value(await ordinary('runtime.workspaces.open', { workspacePath: workspace })).accepted, true);
  const locate = path => ({ command_key: 'workspace_external_file_locate', path });
  rejected(await ordinary('device/execute', locate(originalPath)), 'external_file_not_local');
  const accessible = value(await management('device/execute', locate(originalPath)));
  assert.equal(accessible.success, true);
  assert.equal(accessible.stdout.root, workspace);
  assert.equal(accessible.stdout.relative, filename);
  const { root, rootIdentity } = accessible.stdout;
  const read = (relative, expectedRevision) => management('device/execute', {
    command_key: 'workspace_external_file_read', path: root,
    args: [rootIdentity, relative, 'text', '0'],
    ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
  });
  const verifyBytes = (result, bytes) => {
    assert.equal(result.success, true);
    assert.equal(result.stdout.eof, true);
    assert.deepEqual(Buffer.from(result.stdout.contentBase64, 'base64'), bytes);
    assert.ok(result.stdout.revision);
    return result.stdout.revision;
  };
  const revision = verifyBytes(value(await read(filename)), before);

  // The fixture actor is separate from the Gateway and Native file reader.
  const temporary = join(workspace, 'owned-edit.tmp');
  await writeFile(temporary, after, { flag: 'wx' });
  await rename(temporary, originalPath);
  rejected(await read(filename, revision), 'external_file_changed');
  const current = verifyBytes(value(await read(filename)), after);
  assert.notEqual(current, revision);

  await rename(originalPath, changedPath);
  rejected(await read(filename), 'external_file_unavailable');
  const renamed = value(await management('device/execute', locate(changedPath))).stdout;
  assert.equal(renamed.rootIdentity, rootIdentity);
  verifyBytes(value(await read(renamed.relative)), after);
  rejected(await management('device/execute', locate(outsidePath)), 'external_file_outside_workspace');

  return {
    registeredWorkspace: true, ordinaryPreviewDenied: true, originalSha256: hash(before),
    externalChangeRevalidated: true, staleRevisionDenied: true, newContentSha256: hash(after),
    oldPathDeniedAfterRename: true, renamedPathReadsCurrentBytes: true, unregisteredSiblingDenied: true,
  };
}
