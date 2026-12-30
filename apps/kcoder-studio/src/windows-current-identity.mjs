import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
const run = (file, args, options) => new Promise((resolve, reject) => {
  const { input = '', ...settings } = options;
  const child = execFile(file, args, settings, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
  child.stdin.on('error', reject);
  child.stdin.end(input);
});
const sidPattern = /^S-1-(?:[0-9]+-){1,14}[0-9]+$/;
const source = `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);
$identity=[Security.Principal.WindowsIdentity]::GetCurrent();
try {
 if($null -eq $identity.User){throw 'Current token has no user SID'};
 $result=@{sid=$identity.User.Value;userProfile=[Environment]::GetFolderPath('UserProfile');
  localAppData=[Environment]::GetFolderPath('LocalApplicationData');
  appData=[Environment]::GetFolderPath('ApplicationData');
  programData=[Environment]::GetFolderPath('CommonApplicationData')};
 [Console]::Out.WriteLine(($result|ConvertTo-Json -Compress));
} finally {$identity.Dispose()}`;

const unavailable = reason => Object.assign(new Error(`Windows account identity is unavailable (${reason})`), {
  code: 'WINDOWS_ACCOUNT_IDENTITY_UNAVAILABLE', reason,
});

function windowsPowerShellPath(env) {
  // Windows environment names are case-insensitive, but a spread copy of
  // process.env is an ordinary case-sensitive JavaScript object.
  const key = Object.keys(env || {}).find(name => name.toLowerCase() === 'systemroot');
  const root = env?.SystemRoot ?? (key && env[key]);
  if (typeof root !== 'string' || !win32.isAbsolute(root) || /[\0\r\n]/.test(root))
    throw unavailable('system_directory_unavailable');
  return win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function validWindowsSid(value) {
  return typeof value === 'string' && value.length <= 256 && sidPattern.test(value);
}

/** Read the actual process token and Known Folders. Account/display names and
 * USERNAME/USERDOMAIN never establish this identity or a filesystem grant.
 */
export async function readWindowsCurrentIdentity({ env = process.env, platform = process.platform, execute = run } = {}) {
  if (platform !== 'win32') throw unavailable('unsupported_platform');
  const powershell = windowsPowerShellPath(env);
  const childEnv = { ...process.env };
  // Known Folder expansion needs SystemDrive even in a sanitized launch environment.
  // Repair only this probe's environment, using the selected Windows system path.
  if (!process.env.SystemDrive) {
    for (const key of Object.keys(childEnv)) if (key.toLowerCase() === 'systemdrive') delete childEnv[key];
    childEnv.SystemDrive = win32.parse(powershell).root.replace(/[\\/]$/, '');
  }
  let result;
  try {
    result = await execute(powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 10_000, maxBuffer: 8192, encoding: 'utf8', env: childEnv });
  } catch (error) {
    throw unavailable(error?.code === 'ENOENT' ? 'powershell_unavailable' : error?.killed ? 'timeout' : 'execution_failed');
  }
  let identity;
  try { identity = JSON.parse(result.stdout); } catch { throw unavailable('invalid_identity'); }
  if (!identity || !validWindowsSid(identity.sid)) throw unavailable('invalid_identity');
  const allowed = ['sid', 'userProfile', 'localAppData', 'appData', 'programData'];
  if (Object.keys(identity).some(key => !allowed.includes(key))) throw unavailable('invalid_identity');
  for (const name of allowed.slice(1)) {
    if (typeof identity[name] !== 'string' || identity[name].length > 32767
      || !win32.isAbsolute(identity[name]) || /[\0\r\n]/.test(identity[name])) throw unavailable('invalid_identity');
  }
  return Object.freeze(Object.fromEntries(allowed.map(name => [name, identity[name]])));
}

/** Observation only. Native storage checks remain authoritative at use; this
 * never repairs ACLs, follows a reparse point for mutation or claims a root.
 */
export async function inspectWindowsPrivateDirectory(path, { env = process.env, identity, execute = run } = {}) {
  if (typeof path !== 'string' || !win32.isAbsolute(path) || /[\0\r\n]/.test(path)
    || !validWindowsSid(identity?.sid)) throw unavailable('invalid_identity');
  const inspection = `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);
$me=[Security.Principal.WindowsIdentity]::GetCurrent();
function Read-AclFacts([string]$path){
 $acl=Get-Acl -LiteralPath $path;
 $raw=[Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0);
 $aces=@();
 if($null -ne $raw.DiscretionaryAcl){foreach($ace in $raw.DiscretionaryAcl){
  if($ace -is [Security.AccessControl.CommonAce]){$aces+=@{type=[int]$ace.AceType;flags=[int]$ace.AceFlags;mask=$ace.AccessMask;sid=$ace.SecurityIdentifier.Value}}
  else{$aces+=@{type=[int]$ace.AceType;flags=[int]$ace.AceFlags;mask=0;sid=$null}}
 }};
 $ownerSid=if($null -ne $raw.Owner){$raw.Owner.Value}else{$null};
 return @{ownerSid=$ownerSid;protected=(($raw.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclProtected) -ne 0);aces=@($aces)}
}
try {
 $request=[Console]::In.ReadToEnd()|ConvertFrom-Json;$path=[string]$request.path;
 $state='missing';$aclFacts=$null;$parentFacts=$null;
 try {
  $cursor=[IO.DirectoryInfo]::new($path);
  while($null -ne $cursor){if($cursor.Exists -and (($cursor.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)){$state='reparse_point';break};$cursor=$cursor.Parent};
  $item=$null;
  if($state -ne 'reparse_point'){
   try {$item=Get-Item -Force -LiteralPath $path -ErrorAction Stop}
   catch {if($_.CategoryInfo.Category -eq [System.Management.Automation.ErrorCategory]::ObjectNotFound){$state='missing'}else{$state='identity_unavailable'}}
  };
  if($state -ne 'reparse_point' -and $null -ne $item -and $item.PSIsContainer){
   $aclFacts=Read-AclFacts $path;
   $state='observed';
  }elseif($null -ne $item){$state='unsafe_file'};
  if($state -eq 'missing'){
   $parent=[IO.DirectoryInfo]::new($path).Parent;
   while($null -ne $parent -and !$parent.Exists){$parent=$parent.Parent};
   if($null -ne $parent){$parentFacts=Read-AclFacts $parent.FullName}
  };
 }catch{$state='identity_unavailable'};
 [Console]::Out.WriteLine((@{sid=$me.User.Value;state=$state;acl=$aclFacts;parent=$parentFacts}|ConvertTo-Json -Depth 6 -Compress));
} finally {$me.Dispose()}`;
  let result;
  try {
    const powershell = windowsPowerShellPath(env);
    // Get-Acl must load its Windows PowerShell module even when launched from PowerShell 7.
    const probeEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'));
    probeEnv.PSModulePath = win32.join(win32.dirname(powershell), 'Modules');
    result = await execute(powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(inspection, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 10_000, maxBuffer: 8192, encoding: 'utf8', env: probeEnv, input: JSON.stringify({ path: win32.resolve(path) }) });
  } catch { throw unavailable('execution_failed'); }
  let value;
  try { value = JSON.parse(result.stdout); } catch { throw unavailable('invalid_identity'); }
  const states = ['observed', 'missing', 'reparse_point', 'unsafe_file', 'identity_unavailable'];
  if (value?.sid !== identity.sid || !states.includes(value?.state)
    || Object.keys(value).some(key => !['sid', 'state', 'acl', 'parent'].includes(key))) throw unavailable('invalid_identity');
  return Object.freeze({ state: value.state === 'observed' ? classifyWindowsPrivateDirectoryAcl(value.acl, identity.sid) : value.state,
    trustedParent: value.state === 'observed' && windowsTrustedDataParentAcl(value.acl, identity.sid),
    deviceStorageRepairable: value.state === 'observed' && deviceDirectoryRepairable(value.acl, identity.sid),
    readableParent: value.state === 'observed' && windowsReadableConfigurationParentAcl(value.acl, identity.sid),
    parentTrusted: value.state === 'missing' && windowsTrustedDataParentAcl(value.parent, identity.sid) });
}

const selectionKey = 'Software\\KunlunMeta\\KCoder Studio';
const selectionValue = 'SelectedPrivateProfileV1';
const selectionPath = value => typeof value === 'string' && value.length <= 32767
  && win32.isAbsolute(value) && !/[\0\r\n]/.test(value);

/** This per-user preference is a hint, never an ownership or ACL verdict. */
export async function readWindowsProfileSelection({ env = process.env, identity, execute = run } = {}) {
  const script = `$ErrorActionPreference='Stop';$me=[Security.Principal.WindowsIdentity]::GetCurrent();$key=$null;
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);
try {$key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${selectionKey}');$value=$null;
 if($null -ne $key){$value=$key.GetValue('${selectionValue}',$null)};
 [Console]::Out.WriteLine((@{sid=$me.User.Value;value=$value}|ConvertTo-Json -Compress))
}finally{if($null -ne $key){$key.Dispose()};$me.Dispose()}`;
  let result;
  try { result = await execute(windowsPowerShellPath(env),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 10_000, maxBuffer: 512 * 1024, encoding: 'utf8' }); }
  catch { throw unavailable('execution_failed'); }
  let response, value;
  try { response = JSON.parse(result.stdout); value = response.value === null ? null : JSON.parse(response.value); }
  catch { throw unavailable('invalid_identity'); }
  if (response.sid !== identity.sid) throw unavailable('invalid_identity');
  if (value === null) return null;
  if (![1, 2].includes(value?.version) || value.sid !== identity.sid || !selectionPath(value.sourceDirectory)
    || !selectionPath(value.directory) || Object.keys(value).some(key => !['version', 'sid', 'sourceDirectory', 'directory', 'sourceDataKey', 'dataDirectory', 'serversStore', 'clearCatalogInputs', 'selectionSource'].includes(key))) return null;
  if (value.selectionSource !== undefined && !['interactive', 'installer'].includes(value.selectionSource)) return null;
  if (value.version === 2 && (typeof value.sourceDataKey !== 'string' || !/^[a-f0-9]{64}$/.test(value.sourceDataKey)
    || !selectionPath(value.dataDirectory) || !selectionPath(value.serversStore) || typeof value.clearCatalogInputs !== 'boolean')) return null;
  return Object.freeze(value);
}

export async function saveWindowsProfileSelection({ env = process.env, identity, sourceDirectory, directory,
  sourceDataKey, dataDirectory, serversStore, clearCatalogInputs, selectionSource, execute = run } = {}) {
  if (!validWindowsSid(identity?.sid) || !selectionPath(sourceDirectory) || !selectionPath(directory)) throw unavailable('invalid_identity');
  if (selectionSource !== undefined && !['interactive', 'installer'].includes(selectionSource)) throw unavailable('invalid_identity');
  const data = sourceDataKey === undefined ? {} : { sourceDataKey, dataDirectory, serversStore, clearCatalogInputs };
  if (sourceDataKey !== undefined && (!/^[a-f0-9]{64}$/.test(sourceDataKey) || !selectionPath(dataDirectory)
    || !selectionPath(serversStore) || typeof clearCatalogInputs !== 'boolean')) throw unavailable('invalid_identity');
  const value = JSON.stringify({ version: sourceDataKey === undefined ? 1 : 2, sid: identity.sid, sourceDirectory, directory,
    ...data, ...(selectionSource ? { selectionSource } : {}) });
  const script = `$ErrorActionPreference='Stop';$me=[Security.Principal.WindowsIdentity]::GetCurrent();$key=$null;
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);
try {$value=[Console]::In.ReadToEnd();$parsed=$value|ConvertFrom-Json;
 if($parsed.sid -cne $me.User.Value){throw 'Current profile owner changed'};
 $key=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${selectionKey}');
 $key.SetValue('${selectionValue}',$value,[Microsoft.Win32.RegistryValueKind]::String);
 if([string]$key.GetValue('${selectionValue}','') -cne $value){throw 'Profile preference not confirmed'};
 [Console]::Out.WriteLine('saved')
}finally{if($null -ne $key){$key.Dispose()};$me.Dispose()}`;
  let result;
  try { result = await execute(windowsPowerShellPath(env),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 10_000, maxBuffer: 8192, encoding: 'utf8', input: value }); }
  catch { throw unavailable('execution_failed'); }
  if (result.stdout.trim() !== 'saved') throw unavailable('invalid_identity');
  return true;
}
