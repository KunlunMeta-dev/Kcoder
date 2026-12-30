import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

test('file registration uses a per-user candidate and upgrade leaves it in place', async () => {
  const { build } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(build.files.includes('desktop/file-open-native.mjs'));
  const hook = await readFile(new URL('./windows-shell-installer.nsh', import.meta.url), 'utf8');
  const helper = await readFile(new URL('./windows-shell/install-file-open.ps1', import.meta.url), 'utf8');
  const install = hook.split('!macro customInstall\n')[1].split('!macroend')[0];
  assert.match(install, /\$kcoderStoragePerUser == "1"\s+\$\{AndIf\} \$\{FileExists\} "[^"]+file-open-candidates\.json"/);
  assert.match(install, /install-file-open\.ps1"[^\n]+-Mode Install/);
  const uninstaller = hook.split('!macro customUnInstallSection\n')[1].split('!macroend')[0];
  assert.match(uninstaller, /\$\{GetOptions\} \$R1 "--updated" \$R2\s+\$\{If\} \$\{Errors\}/);
  assert.match(uninstaller, /kcoder-file-open-cleanup\.ps1"[^\n]+-Mode Uninstall/);
  assert.doesNotMatch(uninstaller, /\$installMode != "all"/);
  assert.match(helper, /RegistryHive\]::CurrentUser/);
  assert.match(helper, /RegistryValueKind\]::None/);
  assert.match(helper, /Value = \[byte\[\]\]@\(\)/);
  assert.match(helper, /--open-file "%1"/);
  assert.match(helper, /KCoderFileOpenOwnerV1/);
  assert.match(helper, /SupportedTypes/);
  assert.match(helper, /FriendlyAppName/);
  assert.match(helper, /\$receipt\.sid -cne \$sid -or \$receipt\.exe -ine \$exe/);
  assert.match(helper, /Test-KCoderInstallLocation \(\[Microsoft\.Win32\.Registry\]::LocalMachine\) \$directory/);
  assert.match(helper, /SHChangeNotify/);
  assert.doesNotMatch(helper, /RegistryHive\]::LocalMachine|UserChoice|DeleteSubKeyTree/);
});

test('Windows installer ships real icon and repair script and runs after shortcut setup', async () => {
  const config = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).build;
  assert.equal(config.nsis.include, 'desktop/windows-shell-installer.nsh');
  assert.ok(config.win.extraResources.some(item => item.from === 'desktop/windows-shell' && item.to === 'shell'));
  assert.ok(config.win.extraResources.some(item => item.from.endsWith('/icon.ico') && item.to === 'shell/icon.ico'));
  const hook = await readFile(new URL('./windows-shell-installer.nsh', import.meta.url), 'utf8');
  assert.match(hook, /!macro customInstall/);
  assert.match(hook, /\$newDesktopLink/);
  assert.match(hook, /\$newStartMenuLink/);
  assert.match(hook, /\$0 != 0/);
});

test('combined installer exposes the bundled CLI and cleans PATH only after successful removal', async () => {
  const config = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).build;
  assert.ok(config.win.extraResources.some(item => item.to === 'bin/kcoder.exe'));
  const hook = await readFile(new URL('./windows-shell-installer.nsh', import.meta.url), 'utf8');
  assert.match(hook, /install-cli\.ps1.*-Mode Install -Scope/);
  assert.match(hook, /\$installMode == "all"/);
  const uninstall=hook.split('!macro customUnInstallSection')[1].split('!macroend')[0];
  assert.match(uninstall, /-File "\$PLUGINSDIR\\kcoder-cli-cleanup\.ps1"[^\n]*-Mode Uninstall -Scope/);
  assert.match(hook, /Section "un\.-KCoder CLI PATH"\s+SectionIn RO/);
  const beforeRemoval = hook.split('!macro customUnInstall\n')[1].split('!macroend')[0];
  assert.match(beforeRemoval, /File \/oname=\$PLUGINSDIR\\kcoder-cli-cleanup\.ps1/);
  assert.doesNotMatch(beforeRemoval, /CopyFiles|\$INSTDIR/);
  assert.doesNotMatch(beforeRemoval, /-Mode Uninstall/);
});

test('CLI registration runs before account preparation even in silent repair', async () => {
  const hook = await readFile(new URL('./windows-shell-installer.nsh', import.meta.url), 'utf8');
  const install = hook.split('!macro customInstall\n')[1].split('!macroend')[0];
  const registration = install.slice(0, install.indexOf('Call kcoderCheckStorageAccount'));
  assert.match(registration, /StrCpy \$R0 "User"\s+\$\{If\} \$installMode == "all"\s+StrCpy \$R0 "Machine"/);
  assert.match(registration, /-File "\$PLUGINSDIR\\install-cli\.ps1" -InstallDir "\$INSTDIR\\\." -Mode Install -Scope "\$R0"/);
  assert.match(registration, /IfSilent \+2\s+MessageBox MB_OK\|MB_ICONEXCLAMATION/);
  assert.doesNotMatch(registration, /Quit|Abort/);
  assert.equal(install.match(/-Mode Install -Scope/g)?.length, 1);
  const helper = await readFile(new URL('./windows-shell/install-cli.ps1', import.meta.url), 'utf8');
  assert.match(helper, /if \(\$result\.RefreshEnvironment\)[\s\S]*SendMessageTimeout/);
  assert.doesNotMatch(helper, /HKEY_USERS|Registry\]::Users|SetEnvironmentVariable\(/);
});

test('the installed executable prepares the account before the installer offers to launch', async () => {
  const hook = await readFile(new URL('./windows-shell-installer.nsh', import.meta.url), 'utf8');
  const install = hook.split('!macro customInstall\n')[1].split('!macroend')[0];
  assert.ok(install.includes('ExecWait \'"$INSTDIR\\${APP_EXECUTABLE_FILENAME}" --prepare-windows-startup --storage-install-repair-mobile-ledger$kcoderStorageArgs\''));
  assert.match(install, /ClearErrors\n\s+ExecWait [^\n]+\n\s+\$\{If\} \$\{Errors\}\n\s+\$\{OrIf\} \$0 != 0[\s\S]*?SetErrorLevel 2\s+Quit/);
  assert.match(install, /\$\{If\} \$0 == 3\s+StrCpy \$R0 "\$\(kcoderChannelStorageFailed\)"/);
  assert.match(install, /install-cli\.ps1[^\n]*-Mode Install -Scope "\$R0"[\s\S]*ExecWait [\s\S]*Quit[\s\S]*repair-shortcuts\.ps1[\s\S]*install-file-open\.ps1/);
  assert.equal(hook.split('!macro customUnInstall\n')[1].includes('--prepare-windows-startup'), false);
  const { build } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(build.files.includes('desktop/windows-install-mobile-ledger.mjs'));
  assert.ok(build.win.extraResources.some(item => item.from.endsWith('/windows-input/channel') && item.to === 'kcoder-channel-host'));
});

test('NSIS offers optional data/cache choices and passes only explicit changes to the existing entry', async () => {
  const hook = await readFile(new URL('./windows-shell-installer.nsh', import.meta.url), 'utf8');
  assert.match(hook, /!macro customPageAfterChangeDir\s+Page custom kcoderStoragePage kcoderStoragePageLeave/);
  assert.match(hook, /NSD_CreateDirRequest[^\n]*"\$kcoderDataRoot"/);
  assert.match(hook, /NSD_CreateDirRequest[^\n]*"\$kcoderCacheRoot"/);
  for (const option of ['DATA', 'CACHE']) assert.ok(hook.includes(`/KCODER_${option}_ROOT=`));
  const install = hook.split('!macro customInstall\n')[1].split('!macroend')[0];
  for (const [field, flag] of [['Data', 'data'], ['Cache', 'cache']]) {
    assert.ok(install.includes(`\${If} $kcoder${field}Root != ""\n      StrCpy $kcoderStorageArgs '$kcoderStorageArgs --${flag}-root "$kcoder${field}Root\\."'`));
  }
  assert.match(install, /\$\{If\} \$\{Silent\}\s+StrCpy \$kcoderStorageArgs "\$kcoderStorageArgs --storage-install-silent"/);
  assert.doesNotMatch(hook, /kcoder-storage\.json|WriteRegStr[^\n]*(?:DataRoot|CacheRoot)|KCODER_HOME=/);
});

test('all-user and elevated installs reject explicit roots and defer personal startup', async () => {
  const hook = await readFile(new URL('./windows-shell-installer.nsh', import.meta.url), 'utf8');
  const account = hook.split('Function kcoderCheckStorageAccount\n')[1].split('FunctionEnd')[0];
  assert.match(account, /\$installMode == "all"\s+\$\{OrIf\} \$\{UAC_IsInnerInstance\}\s+\$\{OrIf\} \$\{UAC_IsAdmin\}/);
  assert.match(account, /StrCpy \$kcoderStoragePerUser "0"/);
  assert.match(account, /\$kcoderDataRoot != ""\s+\$\{OrIf\} \$kcoderCacheRoot != ""[\s\S]*SetErrorLevel 2\s+Quit/);
  const install = hook.split('!macro customInstall\n')[1].split('!macroend')[0];
  assert.match(install, /Call kcoderCheckStorageAccount\s+\$\{If\} \$kcoderStoragePerUser == "1"[\s\S]*ExecWait[\s\S]*\$\{Else\}\s+DetailPrint "Personal storage choice deferred/);
});

test('process preflight runs before elevated upgrades and rechecks after manual exit', async () => {
  const hook = await readFile(new URL('./windows-shell-installer.nsh', import.meta.url), 'utf8');
  const check = hook.split('!macro customCheckAppRunning\n')[1].split('!macroend')[0];
  assert.match(hook, /Section "-KCoder elevated process preflight"\s+\$\{If\} \$\{UAC_IsInnerInstance\}\s+!insertmacro customCheckAppRunning/);
  assert.match(hook, /-InstallDir "\$INSTDIR\\\."/);
  assert.match(check, /!ifdef BUILD_UNINSTALLER\n[^\n]+\n\s*StrCpy \$R0 "Directory"/);
  assert.match(check, /kcoderPreflightInspect:\s+!insertmacro kcoderRunProcessPreflight Inspect 45000\s+\$\{If\} \$0 == 0\s+Goto kcoderPreflightComplete/);
  const silent = check.slice(check.indexOf('${If} ${Silent}'), check.indexOf('MessageBox MB_OKCANCEL'));
  assert.match(silent, /DetailPrint "\$\(kcoderProcessesStillRunning\)"/);
  assert.match(silent, /DetailPrint "\$\(kcoderProcessVerificationFailed\)"/);
  assert.match(silent, /SetErrorLevel 2\s+Quit/);
  assert.doesNotMatch(silent, /kcoderRunProcessPreflight Close/);
  assert.match(check, /MessageBox MB_OKCANCEL[^\n]*Continuing will interrupt their active tasks/);
  assert.ok(check.indexOf('kcoderRunProcessPreflight Close') > check.indexOf('MessageBox MB_OKCANCEL'));
  assert.match(check, /StrCpy \$R1 "1"\s+!insertmacro kcoderRunProcessPreflight Close[\s\S]*?\$\{ElseIf\} \$0 == 10\s+Goto kcoderPreflightInspect/);
  assert.match(check, /MessageBox MB_RETRYCANCEL[^\n]*kcoderProcessesStillRunning[^\n]*IDRETRY kcoderPreflightInspect/);
  assert.match(check, /MessageBox MB_RETRYCANCEL[^\n]*kcoderProcessVerificationFailed[^\n]*IDRETRY kcoderPreflightInspect/);
  assert.doesNotMatch(check, /appCannotBeClosed/);
});

test('current-user installers report inaccessible launch parents before querying or closing any installation', async () => {
  const hook = await readFile(new URL('./windows-shell-installer.nsh', import.meta.url), 'utf8');
  const script = await readFile(new URL('./windows-shell/close-installed-processes.ps1', import.meta.url), 'utf8');
  const preflight = hook.split('!macro kcoderRunProcessPreflight MODE TIMEOUT\n')[1].split('!macroend')[0];
  assert.match(preflight, /!ifndef BUILD_UNINSTALLER\s+\$\{If\} \$R0 == "User"\s+StrCpy \$R7 " -RequireReadableLaunchPath"/);
  assert.match(preflight, /\$\{If\} \$0 == 21[\s\S]*kcoderLaunchPathAccessDenied[\s\S]*SetErrorLevel 21\s+Quit/);
  const dispatch = script.split("if ($MyInvocation.InvocationName -ne '.') {")[1];
  assert.match(dispatch, /Test-KCoderLaunchPathAccess \$InstallDir[\s\S]*KCODER_INSTALL_LAUNCH_PATH_ACCESS_DENIED[\s\S]*exit 21[\s\S]*Get-KCoderInstallRoots[\s\S]*Get-KCoderOwnedProcessSnapshot/);
  assert.match(script, /GetFileAttributesW\(prefix \+ current\)[\s\S]*Marshal.GetLastWin32Error\(\) == 5/);
});

test('storage and payload hooks compile with the real NSIS compiler in installer and uninstaller contexts', async t => {
  const run = promisify(execFile);
  try { await run('makensis', ['-VERSION']); }
  catch (error) { if (error.code === 'ENOENT') { t.skip('makensis unavailable'); return; } throw error; }
  let pluginDir = process.env.KCODER_TEST_NSIS_PLUGIN_DIR;
  if (!pluginDir) {
    const cache = join(homedir(), '.cache', 'electron-builder');
    const resourceName = (await readdir(cache).catch(() => [])).find(name => name.startsWith('nsis-resources-'));
    if (!resourceName) { t.skip('offline electron-builder UAC plugin unavailable'); return; }
    const resourceRoot = join(cache, resourceName);
    const resourceVersion = (await readdir(resourceRoot)).find(name => name.startsWith('nsis-resources-'));
    if (!resourceVersion) { t.skip('offline electron-builder UAC plugin unavailable'); return; }
    pluginDir = join(resourceRoot, resourceVersion, 'plugins/x86-unicode');
  }
  const require = createRequire(new URL('../package.json', import.meta.url));
  const builderRequire = createRequire(require.resolve('electron-builder/package.json'));
  const include = join(dirname(builderRequire.resolve('app-builder-lib')), '../templates/nsis/include');
  const root = await mkdtemp(join(tmpdir(), 'owned-nsis-storage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Some makensis builds cannot handle pnpm's long hashed dependency path.
  // Compile the exact installed template from a short, private include path.
  await cp(include, join(root, 'include'), { recursive: true });
  const catalog = join(root, 'payload-fixture.json');
  await writeFile(catalog, '{}');
  for (const uninstaller of [false, true]) {
    const path = join(root, `${uninstaller ? 'uninstaller' : 'installer'}.nsi`);
    const source = `Unicode true
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "MUI2.nsh"
!addincludedir "${join(root, 'include')}"
!addplugindir "${pluginDir}"
!include "extractAppPackage.nsh"
!define APP_GUID "owned-storage-compile"
!define KCODER_PAYLOAD_CATALOG "${catalog}"
!define KCODER_PAYLOAD_SHA256 "${'0'.repeat(64)}"
!define APP_EXECUTABLE_FILENAME "fixture.exe"
${uninstaller ? '!define BUILD_UNINSTALLER' : ''}
Var installMode
Var newDesktopLink
Var newStartMenuLink
!include "${fileURLToPath(new URL('./windows-shell-installer.nsh', import.meta.url))}"
Name "Owned storage syntax fixture"
OutFile "${join(root, `${uninstaller ? 'uninstaller' : 'installer'}.exe`)}"
${uninstaller ? '' : '!insertmacro customPageAfterChangeDir'}
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"
${uninstaller ? '' : 'Function .onInit\n!insertmacro customInit\nFunctionEnd'}
Section "install"
${uninstaller ? 'WriteUninstaller "$TEMP\\owned-storage-compile-uninstall.exe"' : '!insertmacro customCheckAppRunning\n!insertmacro extractUsing7za "$TEMP\\owned-payload.7z"\n!insertmacro customInstall'}
SectionEnd
${uninstaller ? 'Section "un.fixture"\n!insertmacro customCheckAppRunning\n!insertmacro customUnInstall\nSectionEnd\n!insertmacro customUnInstallSection' : ''}
`;
    await writeFile(path, source);
    await run('makensis', ['-NOCD', '-V2', path], { maxBuffer: 1024 * 1024 });
  }
});
