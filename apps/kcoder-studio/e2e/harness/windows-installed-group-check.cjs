const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const leaf = 'windows-installed-group-request.json';
const pins = {
  nativeSha256: 'resources/bin/kcoder.exe',
  hostSha256: 'kcoder-studio.exe',
  manifestSha256: 'resources/kcoder-release-manifest.json',
};

function validateGroupInstallerRequest(request) {
  assert.equal(request?.schemaVersion, 1);
  assert.match(request.owner, /^[a-f0-9-]{36}$/);
  for (const key of Object.keys(pins)) assert.match(request[key] ?? '', /^[a-f0-9]{64}$/);
  if (request.entryOnly !== undefined) assert.equal(typeof request.entryOnly, 'boolean');
  return request;
}

/** Read only explicit owned fixtures; pin actual installed bytes before UI assertions. */
function readInstalledGroupRequest(artifacts, installation, directInstall) {
  const input = path.join(artifacts, leaf);
  if (!fs.existsSync(input)) return null;
  assert.equal(directInstall, true, 'Group setup verification requires the actual owned installation');
  const request = validateGroupInstallerRequest(JSON.parse(fs.readFileSync(input, 'utf8')));
  const owner = JSON.parse(fs.readFileSync(path.join(artifacts, '.owner.json'), 'utf8'));
  assert.equal(request.owner, owner.owner, 'Installer group fixture owner changed');
  const relative = path.relative(path.resolve(artifacts), path.resolve(installation));
  assert.ok(relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
  for (const [key, relativePath] of Object.entries(pins)) {
    const file = path.join(installation, relativePath);
    const info = fs.lstatSync(file);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.nlink === 1);
    assert.equal(createHash('sha256').update(fs.readFileSync(file)).digest('hex'), request[key], `Installed ${key} changed`);
  }
  return request;
}

/** Correlate only bounded protocol metadata, without retaining cookies or model text. */
function groupListSucceeded(trace) {
  const pending = new Set();
  for (const row of trace) {
    const key = `${row.socket}:${row.id}`;
    if (row.direction === 'sent' && row.method === 'group/list') pending.add(key);
    if (row.direction === 'received' && pending.has(key)) {
      pending.delete(key);
      if (row.errorCode === undefined && row.resultKeys?.includes('rooms')) return true;
    }
  }
  return false;
}

module.exports = { leaf, validateGroupInstallerRequest, readInstalledGroupRequest, groupListSucceeded };
