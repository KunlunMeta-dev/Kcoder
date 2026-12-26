import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { link, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, toNamespacedPath } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const helper = fileURLToPath(new URL('./windows-shell/copy-install-payload.ps1', import.meta.url));
const required = [
  'kcoder-studio.exe', 'resources/app.asar', 'resources/bin/kcoder.exe',
  'resources/bin/kcoder-process-supervisor.exe', 'resources/kcoder-release-manifest.json', 'resources/shell/install-cli.ps1',
];
const manifestLeaf = 'resources/kcoder-release-manifest.json';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-payload-copy-'));
  t.after(() => rm(toNamespacedPath(root), { recursive: true, force: true }));
  const source = join(root, 'extracted payload');
  const target = join(root, '安装 directory', 'd'.repeat(114));
  await mkdir(toNamespacedPath(target), { recursive: true });
  for (const leaf of required) {
    if (leaf !== manifestLeaf) await writeSource(join(source, leaf), 'abcd');
  }
  await writeManifest(source);
  return { root, source, target };
}

async function writeManifest(source, additional = []) {
  const names = required.filter(leaf => leaf.startsWith('resources/') && leaf !== manifestLeaf)
    .map(leaf => leaf.slice('resources/'.length)).concat(additional);
  const resources = [];
  for (const path of names) {
    const data = await readFile(toNamespacedPath(join(source, 'resources', path)));
    resources.push({ path, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') });
  }
  await writeSource(join(source, manifestLeaf), JSON.stringify({ schemaVersion: 1, kind: 'studio-desktop', platform: 'win32', resources }));
  const files = resources.map(item => ({ ...item, path: 'resources/' + item.path }));
  for (const path of [required[0], manifestLeaf]) {
    const data = await readFile(toNamespacedPath(join(source, path)));
    files.push({ path, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') });
  }
  await writeSource(join(dirname(source), 'catalog.json'), JSON.stringify({
    schemaVersion: 1, kind: 'studio-desktop', platform: 'win32', resources: files,
  }));
}

async function writeSource(file, value) {
  await mkdir(toNamespacedPath(dirname(file)), { recursive: true });
  await writeFile(toNamespacedPath(file), value);
}

async function copy(source, target, expected, scope = 'current') {
  const catalog = join(dirname(source), 'catalog.json');
  const digest = expected ?? createHash('sha256').update(await readFile(catalog)).digest('hex');
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper,
    '-InstallScope', scope, '-Source', source, '-Destination', target, '-Catalog', catalog, '-ExpectedSha256', digest], { windowsHide: true, timeout: 120_000 });
}

test('a pinned electron-builder hook selects the Studio payload copy before any Shell fallback', async () => {
  const require = createRequire(new URL('../package.json', import.meta.url));
  const builder = createRequire(require.resolve('electron-builder/package.json'));
  const include = join(dirname(builder.resolve('app-builder-lib')), '../templates/nsis/include');
  const template = await readFile(join(include, 'extractAppPackage.nsh'), 'utf8');
  assert.match(template, /!ifmacrodef kcoderCopyExtractedPayload\s+!insertmacro kcoderCopyExtractedPayload[^\n]+\s+!else[\s\S]*CopyFiles \/SILENT/);
  const source = await readFile(helper, 'utf8');
  assert.match(source, /Inventory\(\$Catalog, \$ExpectedSha256\)/);
  assert.match(source, /Hex\(hash.Hash\) != pair.Value.Hash/);
  assert.doesNotMatch(source, /robocopy\.exe/);
  const hook = await readFile(new URL('./windows-shell-installer.nsh', import.meta.url),'utf8');
  assert.match(hook, /KCODER_PAYLOAD_SHA256/);
  assert.match(hook, /-InstallScope "\$kcoderPayloadScope"/);
  assert.match(source, /ProtectDirectory\(destination, shared, source\)/);
  assert.doesNotMatch(hook, /(?:-File|CopyFiles \/SILENT) "\$INSTDIR\\resources\\shell\\.*\.ps1"/);
});

test('Windows payload copy reaches long files, replaces equal-size content, and preserves destination extras', { skip: process.platform !== 'win32' }, async t => {
  const { source, target } = await fixture(t);
  const member = join('resources', 'p'.repeat(122), 'q'.repeat(31), 'LICENSE.txt');
  const sourceFile = join(source, member), targetFile = join(target, member);
  assert.ok(targetFile.length > 270);
  await writeSource(sourceFile, 'fresh');
  await writeManifest(source, [member.split('\\').slice(1).join('/')]);
  await writeSource(targetFile, 'stale');
  const date = new Date('2026-01-01T00:00:00.000Z');
  for (const file of [sourceFile, targetFile]) await utimes(toNamespacedPath(file), date, date);
  assert.equal((await stat(toNamespacedPath(sourceFile))).mtimeMs, (await stat(toNamespacedPath(targetFile))).mtimeMs);
  const extra = join(target, 'keep.txt');
  await writeSource(extra, 'retain');
  await copy(source, target);
  assert.equal(await readFile(toNamespacedPath(targetFile), 'utf8'), 'fresh');
  assert.equal(await readFile(toNamespacedPath(extra), 'utf8'), 'retain');
  for (const leaf of required) {
    assert.deepEqual(await readFile(toNamespacedPath(join(target, leaf))), await readFile(toNamespacedPath(join(source, leaf))));
  }
});

test('Windows payload copy rejects a linked target directory or an aliased target file', { skip: process.platform !== 'win32' }, async t => {
  const { root, source, target } = await fixture(t);
  const outside = join(root, 'outside');
  const original = join(outside, 'app.asar');
  await writeSource(original, 'preserve');
  const resources = join(target, 'resources');
  await symlink(outside, resources, 'junction');
  await assert.rejects(copy(source, target), error => error.code === 2 && /redirected/.test(error.stdout));
  assert.equal(await readFile(original, 'utf8'), 'preserve');
  await rm(resources);
  await mkdir(resources);
  await link(original, join(resources, 'app.asar'));
  await assert.rejects(copy(source, target), error => error.code === 2 && /shared with another path/.test(error.stdout));
  assert.equal(await readFile(original, 'utf8'), 'preserve');
  assert.equal(await readFile(join(resources, 'app.asar'), 'utf8'), 'preserve');
});

test('Windows payload copy rejects an installation path through an ancestor junction', { skip: process.platform !== 'win32' }, async t => {
  const { root, source } = await fixture(t);
  const outside = join(root, 'redirected');
  await mkdir(join(outside, 'child'), { recursive: true });
  const junction = join(root, 'junction');
  await symlink(outside, junction, 'junction');
  await assert.rejects(copy(source, join(junction, 'child')), error => error.code === 2 && /redirected/.test(error.stdout));
  await assert.rejects(stat(join(outside, 'child', 'kcoder-studio.exe')), { code: 'ENOENT' });
});

test('Windows payload copy accepts a DOS short spelling for a normal installation directory', { skip: process.platform !== 'win32' }, async t => {
  const { source, target } = await fixture(t);
  const code = String.raw`
Add-Type -TypeDefinition @"
using System.Runtime.InteropServices;
using System.Text;
public class KcoderTestShortPath {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    public static extern uint GetShortPathNameW(string path, StringBuilder output, uint capacity);
}
"@
$buffer=[Text.StringBuilder]::new(32768)
$length=[KcoderTestShortPath]::GetShortPathNameW($env:KCODER_TEST_INSTALL_PATH,$buffer,$buffer.Capacity)
if($length -eq 0 -or $length -ge $buffer.Capacity){exit 1}
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$buffer.ToString()
`;
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64')],
    { env: { ...process.env, KCODER_TEST_INSTALL_PATH:target }, windowsHide:true });
  const short = stdout.trim();
  if (short.toLowerCase() === target.toLowerCase()) { t.skip('volume did not allocate DOS short names'); return; }
  await copy(source, short);
  assert.equal(await readFile(toNamespacedPath(join(target, 'kcoder-studio.exe')), 'utf8'), 'abcd');
});

test('Windows payload copy rejects an incomplete extraction before writing destination files', { skip: process.platform !== 'win32' }, async t => {
  const { source, target } = await fixture(t);
  const path = 'nested/' + 'm'.repeat(100) + '/unpacked.dat';
  const staged = join(source, 'resources', path);
  await writeSource(staged, 'listed payload');
  await writeManifest(source, [path]);
  await rm(toNamespacedPath(staged));
  await assert.rejects(copy(source, target), error => error.code === 2 && /inventory verification failed/.test(error.stdout));
  await assert.rejects(stat(toNamespacedPath(join(target, 'kcoder-studio.exe'))), { code: 'ENOENT' });
});

test('only catalogued content with the expected digest can be published', { skip: process.platform !== 'win32' }, async t => {
  const { source, target } = await fixture(t);
  await assert.rejects(copy(source, target, '0'.repeat(64)), error => error.code === 2 && /index did not match/.test(error.stdout));
  await writeSource(join(source, 'resources/app.asar'), 'efgh');
  await assert.rejects(copy(source, target), error => error.code === 2 && /digest verification failed/.test(error.stdout));
  await assert.rejects(stat(join(target, 'kcoder-studio.exe')), { code: 'ENOENT' });
  await writeSource(join(source, 'resources/app.asar'), 'abcd');
  await writeSource(join(source, 'extra.txt'), 'not part of the package');
  await copy(source, target);
  await assert.rejects(stat(join(target, 'extra.txt')), { code: 'ENOENT' });
});

for (const scope of ['current', 'all']) {
  test(`Windows ${scope} installation removes inherited shared write access and supports upgrades`,
    {skip:process.platform !== 'win32'}, async t => {
      const {source,target} = await fixture(t);
      const inspect = statement => run(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
        ['-NoProfile','-NonInteractive','-Command', "$ErrorActionPreference='Stop';" + statement],
        {env:{...process.env,KCODER_TEST_DEST:target,KCODER_TEST_SCOPE:scope},windowsHide:true});
      await inspect(`
        $acl=Get-Acl -LiteralPath $env:KCODER_TEST_DEST
        $users=[System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
        $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($users,'Modify','ContainerInherit,ObjectInherit','None','Allow'))
        Set-Acl -LiteralPath $env:KCODER_TEST_DEST -AclObject $acl
      `);
      await copy(source,target,undefined,scope);
      await copy(source,target,undefined,scope);
      await inspect(`
        foreach ($name in @($env:KCODER_TEST_DEST,(Join-Path $env:KCODER_TEST_DEST 'kcoder-studio.exe'))) {
          $acl=Get-Acl -LiteralPath $name
          $read=$false
          foreach ($entry in $acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])) {
            if ($entry.IdentityReference.Value -ne 'S-1-5-32-545' -or $entry.AccessControlType -ne 'Allow') {continue}
            if ([int]$entry.FileSystemRights -band 0x500D0156) {throw 'Shared write grant remained'}
            if ([int]$entry.FileSystemRights -band 1) {$read=$true}
          }
          if ($env:KCODER_TEST_SCOPE -eq 'all' -and !$read) {throw 'Missing shared read grant'}
        }
      `);
    });
}
