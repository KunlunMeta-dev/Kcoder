const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { leaf, validateGroupInstallerRequest, readInstalledGroupRequest, groupListSucceeded } = require('./windows-installed-group-check.cjs');

test('installed group validation pins actual resources and rejects changed bytes or foreign ownership', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kcoder-installed-group-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const install = path.join(root, 'Installed Studio');
  const request = { schemaVersion: 1, owner: '12345678-1234-1234-1234-123456789abc' };
  for (const [key, name] of Object.entries({ nativeSha256: 'resources/bin/kcoder.exe', hostSha256: 'kcoder-studio.exe', manifestSha256: 'resources/kcoder-release-manifest.json' })) {
    const file = path.join(install, name), bytes = Buffer.from(name);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes);
    request[key] = createHash('sha256').update(bytes).digest('hex');
  }
  fs.writeFileSync(path.join(root, '.owner.json'), JSON.stringify({ owner: request.owner }));
  assert.equal(readInstalledGroupRequest(root, install, true), null);
  fs.writeFileSync(path.join(root, leaf), JSON.stringify(request));
  assert.equal(validateGroupInstallerRequest({ ...request, entryOnly: true }).entryOnly, true);
  assert.throws(() => validateGroupInstallerRequest({ ...request, entryOnly: '1' }));
  assert.deepEqual(readInstalledGroupRequest(root, install, true), request);
  assert.throws(() => readInstalledGroupRequest(root, install, false), /actual owned/);
  fs.writeFileSync(path.join(root, '.owner.json'), JSON.stringify({ owner: 'foreign' }));
  assert.throws(() => readInstalledGroupRequest(root, install, true), /owner changed/);
  fs.writeFileSync(path.join(root, '.owner.json'), JSON.stringify({ owner: request.owner }));
  fs.writeFileSync(path.join(install, 'kcoder-studio.exe'), 'changed');
  assert.throws(() => readInstalledGroupRequest(root, install, true), /hostSha256 changed/);
});

test('group list success requires the same socket and request identity with a successful rooms response', () => {
  const sent = { socket: 'owned', id: 4, direction: 'sent', method: 'group/list' };
  const reply = { socket: 'owned', id: 4, direction: 'received', resultKeys: ['rooms', 'unavailable'] };
  assert.equal(groupListSucceeded([sent, reply]), true);
  for (const patch of [{ socket: 'foreign' }, { id: 5 }, { resultKeys: ['error'] }, { errorCode: -32000 }]) {
    assert.equal(groupListSucceeded([sent, { ...reply, ...patch }]), false);
  }
  assert.equal(groupListSucceeded([sent]), false);
  assert.equal(groupListSucceeded([reply]), false);
});
