import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { win32 } from 'node:path';
import { WORKSPACE_EXTERNAL_FILE_EXTENSIONS as extensions } from '../shared/workspaceFileFormats.mjs';
import { ensureFileOpenCandidates } from './windows-file-associations.mjs';

function fixture({ missing = [], missingVerbs = [], fail = false } = {}) {
  const root = 'D:\\安装 目录\\KCoder Studio';
  const calls = [];
  const options = {
    platform: 'win32', packaged: true, executable: win32.join(root, 'kcoder-studio.exe'),
    resources: win32.join(root, 'resources'), systemRoot: 'C:\\Windows',
    inspect: async () => ({ isFile: () => true, isSymbolicLink: () => false, nlink: 1, size: 256 }),
    read: async () => Buffer.from(JSON.stringify({ version: 1, extensions })),
    execute: async (file, args, run) => {
      calls.push({file, args, run});
      if (fail) throw Object.assign(new Error('unavailable'), {code:'EACCES'});
      if (file.endsWith('reg.exe') && args.includes('/k')) return {
        stdout: extensions.filter(ext => !missingVerbs.includes(ext))
          .map(ext => 'HKEY_CURRENT_USER\\Software\\Classes\\SystemFileAssociations\\.' + ext + '\\shell\\KCoderStudio.Open\r\n').join(''),
      };
      if (file.endsWith('reg.exe')) return { stdout: extensions.filter(ext => !missing.includes(ext))
        .map(ext => '    .' + ext + '    REG_SZ    \r\n').join('') };
      return {stdout:''};
    },
  };
  return {options, calls, root};
}

test('ordinary launches with complete SupportedTypes and verbs avoid PowerShell', async () => {
  const {options,calls} = fixture();
  assert(extensions.includes('html') && extensions.includes('htm'));
  await ensureFileOpenCandidates(options);
  assert.equal(calls.length,2);
  assert.equal(calls[1].file, calls[0].file);
  assert.ok(calls[1].args.includes('KCoderStudio.Open'));
  assert.equal(calls[0].file,'C:\\Windows\\System32\\reg.exe');
  assert.equal(calls[0].args[0],'query');
  assert.equal(calls[0].args[1],'HKCU\\Software\\Classes\\Applications\\kcoder-studio.exe\\SupportedTypes');
  assert(calls[0].args.includes('/reg:64'));
});

test('upgrades an existing Open With registration when an Explorer command is missing', async () => {
  const {options,calls} = fixture({ missingVerbs:['wav'] });
  await ensureFileOpenCandidates(options);
  assert.equal(calls.length, 3);
  assert.ok(calls[2].args.includes('Repair'));
});

test('missing HTML candidates invoke only the installed helper in repair mode', async () => {
  for (const missing of [['html'], ['htm'], extensions]) {
    const {options,calls,root} = fixture({missing});
    await ensureFileOpenCandidates(options);
    assert.equal(calls.length,2);
    const run = calls[1];
    assert.equal(run.file,'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.equal(run.args[run.args.indexOf('-InstallDir')+1],root);
    assert.equal(run.args[run.args.indexOf('-Mode')+1],'Repair');
    assert.equal(run.args[run.args.indexOf('-File')+1],win32.join(root,'resources','shell','install-file-open.ps1'));
    assert.equal(run.run.windowsHide,true);
    assert(!run.run.shell);
    assert(!Object.keys(run.run.env).some(name=>/TOKEN|SECRET|KEY|PROVIDER/i.test(name)));
  }
});

test('development, unpacked, opt-out, replaced helpers and unreadable registry cannot start registration', async () => {
  const missing = async () => { throw Object.assign(new Error('absent'), {code:'ENOENT'}); };
  for (const override of [
    {platform:'linux'}, {packaged:false}, {executable:'D:\\other.exe'},
    {resources:'C:\\elsewhere'}, {systemRoot:'relative'}, {read:missing},
    {inspect:missing}, {inspect:async()=>({isFile:()=>true,isSymbolicLink:()=>true})},
    {read:async()=>Buffer.from('{"version":1,"extensions":["html"]}')},
  ]) {
    const {options,calls}=fixture({missing:extensions});
    await ensureFileOpenCandidates({...options,...override}).catch(()=>{});
    assert.equal(calls.length,0);
  }
  const {options,calls}=fixture({fail:true});
  await assert.rejects(ensureFileOpenCandidates(options));
  assert.equal(calls.length,1);
});

test('the Windows repair module is bundled only for the ordinary desktop startup path', async () => {
  const {build}=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
  assert(build.files.includes('desktop/windows-file-associations.mjs'));
  assert(build.files.includes('desktop/windows-shell/install-file-open.ps1'));
  const source=await readFile(new URL('./main.mjs',import.meta.url),'utf8');
  assert.match(source,/async function afterDesktopStartup\(\)[\s\S]*ensureFileOpenCandidates\(/);
  assert.match(source,/Promise\.all\(\[stopGateway\(\), stopStudioUpdate\(\), fileAssociationTask\]/);
});

test('an absent application key allows repair but a replaced helper cannot run', async () => {
  const { options, calls } = fixture();
  const execute = async (path, ...args) => {
    if (path.endsWith('reg.exe')) throw Object.assign(new Error('missing'), { code: 1 });
    return options.execute(path, ...args);
  };
  await ensureFileOpenCandidates({ ...options, execute });
  assert.equal(calls.length, 1);
  const read = path => path instanceof URL ? Buffer.from('unexpected') : options.read();
  await assert.rejects(ensureFileOpenCandidates({ ...options, execute, read }), /OPEN_WITH_HELPER_CHANGED/);
  assert.equal(calls.length, 1);
});

test('PowerShell uses an in-memory registry for ownership, rollback and Open With candidates', async t => {
  const host = process.platform === 'win32'
    ? win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'pwsh';
  const helper = fileURLToPath(new URL('./windows-shell/install-file-open.ps1', import.meta.url));
  const testScript = fileURLToPath(new URL('./windows-file-associations.verify.ps1', import.meta.url));
  try {
    const { stdout } = await promisify(execFile)(host, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', testScript, '-Helper', helper,
    ], { timeout: 30000, windowsHide: true });
    assert.match(stdout, /IN_MEMORY_OPEN_WITH_VERIFIED/);
  } catch (error) {
    if (error.code === 'ENOENT' && process.platform !== 'win32') return t.skip('PowerShell is unavailable');
    throw error;
  }
});
