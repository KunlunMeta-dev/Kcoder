import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { win32 } from 'node:path';
import { promisify } from 'node:util';
import { WORKSPACE_EXTERNAL_FILE_EXTENSIONS as extensions } from '../shared/workspaceFileFormats.mjs';

const run = promisify(execFile);
const executableName = 'kcoder-studio.exe';
const supportedTypes = 'HKCU\\Software\\Classes\\Applications\\kcoder-studio.exe\\SupportedTypes';

const associations = 'HKCU\\Software\\Classes\\SystemFileAssociations';

/** The installer may have run under a different SID. Check only after the
 * workbench is visible. The helper revalidates the NSIS location and owner. */
export async function ensureFileOpenCandidates({
  packaged, executable = process.execPath, resources = process.resourcesPath,
  platform = process.platform, systemRoot = process.env.SystemRoot,
  inspect = lstat, read = readFile, execute = run,
}) {
  if (platform !== 'win32' || !packaged || !/^[a-z]:\\/i.test(executable) ||
      !/^[a-z]:\\/i.test(systemRoot) || win32.basename(executable).toLowerCase() !== executableName) return;
  const directory = win32.dirname(executable);
  if (resources?.toLowerCase() !== win32.join(directory, 'resources').toLowerCase()) return;
  const shell = win32.join(resources, 'shell');
  const manifest = win32.join(shell, 'file-open-candidates.json');
  const helper = win32.join(shell, 'install-file-open.ps1');
  try {
    for (const path of [manifest, win32.join(directory, 'Uninstall ' + executableName), helper]) {
      const info = await inspect(path);
      if (!info.isFile() || info.isSymbolicLink() || (info.nlink !== undefined && info.nlink !== 1) ||
          (path === manifest && info.size > 8192) || (path === helper && info.size > 128 * 1024)) return;
    }
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const formats = JSON.parse((await read(manifest)).toString('utf8'));
  if (formats.version !== 1 || JSON.stringify(formats.extensions) !== JSON.stringify(extensions)) return;

  const system = win32.join(systemRoot, 'System32');
  const powershell = win32.join(system, 'WindowsPowerShell', 'v1.0');
  const options = {
    windowsHide: true, timeout: 3000, maxBuffer: 64 * 1024,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        /^(APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|USERPROFILE|TEMP|TMP)$/i.test(name))),
      SystemRoot: systemRoot, PATH: system, PSModulePath: win32.join(powershell, 'Modules'),
    },
  };
  try {
    const { stdout } = await execute(win32.join(system, 'reg.exe'), ['query', supportedTypes, '/reg:64'], options);
    const current = new Set([...stdout.matchAll(/^\s*\.([a-z0-9]+)\s+REG_SZ[ \t]*\r?$/gim)].map(match => match[1].toLowerCase()));
    if (extensions.every(ext => current.has(ext))) {
      // Older installations already have every SupportedTypes entry but no
      // explicit Explorer action. Query all verb keys in one registry call.
      const verbs = await execute(win32.join(system, 'reg.exe'), [
        'query', associations, '/s', '/k', '/f', 'KCoderStudio.Open', '/e', '/reg:64',
      ], options);
      const registered = new Set([...verbs.stdout.matchAll(/\\SystemFileAssociations\\\.([a-z0-9]+)\\shell\\KCoderStudio\.Open\s*$/gim)]
        .map(match => match[1].toLowerCase()));
      if (extensions.every(ext => registered.has(ext))) return;
    }
  } catch (error) {
    if (error.code !== 1) throw error;
  }
  // Do not run a replaced loose helper. Its sealed copy lives beside this module.
  const [script, sealed] = await Promise.all([read(helper), read(new URL('./windows-shell/install-file-open.ps1', import.meta.url))]);
  if (!script.equals(sealed)) throw new Error('OPEN_WITH_HELPER_CHANGED');
  await execute(win32.join(powershell, 'powershell.exe'), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper,
    '-InstallDir', directory, '-ExecutableName', executableName, '-Mode', 'Repair',
  ], { ...options, timeout: 30000 });
}
