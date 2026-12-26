import { spawn } from 'node:child_process';
import { win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';

const handoffScript = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$installer = $env:KCODER_UPDATE_INSTALLER_EXE
$owner = $null
$lock = $null
$installerProcess = $null
$installerExitCode = $null
$committed = $false
$failed = $false
try {
  $owner = [Diagnostics.Process]::GetProcessById([int]$env:KCODER_UPDATE_OWNER_PID)
  $null = $owner.Handle
  if ($owner.MainModule.FileName -ine $env:KCODER_UPDATE_CURRENT_EXE) { exit 1 }

  # Keep a Windows handle that denies writes and replacement through launch.
  $lock = [IO.File]::Open($installer, 'Open', 'Read', 'Read')
  $sha256 = [Security.Cryptography.SHA256]::Create()
  try { $hash = [BitConverter]::ToString($sha256.ComputeHash($lock)).Replace('-', '') }
  finally { $sha256.Dispose() }
  if ($hash -ine $env:KCODER_UPDATE_EXPECTED_SHA256) { exit 1 }

  $signers = foreach ($path in @($env:KCODER_UPDATE_CURRENT_EXE, $installer)) {
    $signature = Microsoft.PowerShell.Security\Get-AuthenticodeSignature -LiteralPath $path
    if ($signature.SignatureType -ne 'Authenticode' -or !$signature.SignerCertificate) { exit 1 }
    $der = $signature.SignerCertificate.GetRawCertData()
    if ($env:KCODER_UPDATE_SIGNER_SHA256) {
      $digest = [Security.Cryptography.SHA256]::Create()
      try { $fingerprint = [BitConverter]::ToString($digest.ComputeHash($der)).Replace('-', '') }
      finally { $digest.Dispose() }
      if ($fingerprint -ine $env:KCODER_UPDATE_SIGNER_SHA256) { exit 1 }
    }
    if ($signature.Status -ne 'Valid') {
      # A pinned private release needs independent cryptographic evidence
      # covering the version and every byte of the locked installer.
      if (!$env:KCODER_UPDATE_SIGNER_SHA256 -or !$env:KCODER_UPDATE_PROOF -or
          $signature.Status -notin @('UnknownError','NotTrusted')) { exit 1 }
      $cert = $signature.SignerCertificate
      if ($cert.Subject -cne $cert.Issuer -or $cert.NotBefore -gt [DateTime]::Now -or $cert.NotAfter -lt [DateTime]::Now) { exit 1 }
      $chain = New-Object Security.Cryptography.X509Certificates.X509Chain
      try {
        $null = $chain.ChainPolicy.ApplicationPolicy.Add((New-Object Security.Cryptography.Oid '1.3.6.1.5.5.7.3.3'))
        $null = $chain.Build($cert)
        if ($chain.ChainElements.Count -ne 1 -or $chain.ChainStatus.Length -ne 1 -or
            $chain.ChainStatus[0].Status -ne 'UntrustedRoot') { exit 1 }
      } finally { $chain.Dispose() }
      $rsa = [Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPublicKey($cert)
      try {
        $data = [Text.Encoding]::ASCII.GetBytes('KCoder-Studio-Update-v1|' + $env:KCODER_UPDATE_VERSION + '|' + $hash.ToLowerInvariant())
        if ($rsa.KeySize -lt 2048 -or !$rsa.VerifyData($data, [Convert]::FromBase64String($env:KCODER_UPDATE_PROOF),
            [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)) { exit 1 }
      } finally { $rsa.Dispose() }
    }
    [Convert]::ToBase64String($der)
  }
  if ($signers.Count -ne 2 -or $signers[0] -cne $signers[1]) { exit 1 }

  # Release only our private console when Studio closes its handshake pipes.
  Add-Type -Namespace KCoder -Name UpdateConsole -MemberDefinition '[System.Runtime.InteropServices.DllImport("kernel32.dll")] public static extern bool FreeConsole();'
  [Console]::WriteLine('ready')
  [Console]::Out.Flush()
  if ([Console]::ReadLine() -cne 'install') { exit 1 }
  $committed = $true
  [Console]::WriteLine('scheduled')
  [Console]::Out.Flush()
  if (![KCoder.UpdateConsole]::FreeConsole()) { throw 'Cannot release update console.' }

  if (!$owner.WaitForExit(120000) -or $owner.ExitCode -ne 0) { throw 'Studio did not exit cleanly.' }
  $installerProcess = Start-Process -FilePath $installer -Wait -PassThru
  $installerExitCode = $installerProcess.ExitCode
  if ($null -eq $installerExitCode -or $installerExitCode -ne 0) { throw 'The Studio installer did not exit successfully.' }
} catch {
  if (!$committed) { exit 1 }
  $failed = $true
} finally {
  if ($installerProcess) { $installerProcess.Dispose() }
  if ($owner) { $owner.Dispose() }
  if ($lock) { $lock.Dispose() }
  if ($committed) {
    try {
      [IO.File]::Delete($installer)
      [IO.Directory]::Delete([IO.Path]::GetDirectoryName($installer))
    } catch {}
  }
}
if ($failed) {
  Add-Type -AssemblyName System.Windows.Forms
  if ($env:KCODER_UPDATE_LANGUAGE -eq 'zh') {
    $message = 'KCoder Studio 更新未完成。请重新打开 Studio 后再试。'
    if ($null -ne $installerExitCode) { $message += ' 安装程序退出代码：' + $installerExitCode }
  } else {
    $message = 'The KCoder Studio update did not complete. Reopen Studio and try again.'
    if ($null -ne $installerExitCode) { $message += ' Installer exit code: ' + $installerExitCode }
  }
  [void][Windows.Forms.MessageBox]::Show($message, 'KCoder Studio')
  exit 1
}
`;

export function scheduleWindowsUpdate(installer, {
  currentExecutable, expectedSha256, signerSha256, updateVersion, proof, signal, authorize, language, ownerPid = process.pid,
  systemRoot = process.env.SystemRoot, start = spawn,
}) {
  const failure = () => new Error('Windows could not verify and schedule the Studio update.');
  if (proof !== undefined && (!signerSha256 || typeof proof !== 'string' ||
      !/^[A-Za-z0-9+/]{340,1366}={0,2}$/.test(proof) || !/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(updateVersion))) throw failure();
  if (typeof systemRoot !== 'string' || !/^[a-z]:[\\/]/i.test(systemRoot) ||
      (signerSha256 !== undefined && (typeof signerSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(signerSha256))) ||
      !win32.isAbsolute(currentExecutable) || !win32.isAbsolute(installer) ||
      !/^[a-f0-9]{64}$/.test(expectedSha256)) throw failure();
  signal?.throwIfAborted();

  const powershell = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
  // Windows PowerShell needs a console to start. An attached child belongs to the
  // Studio process job and can be killed before it observes Studio's exit.
  const child = start(win32.join(systemRoot, 'System32', 'conhost.exe'),
    ['--headless', win32.join(powershell, 'powershell.exe'), '-NoLogo', '-NoProfile',
      '-NonInteractive', '-EncodedCommand', Buffer.from(handoffScript, 'utf16le').toString('base64')], {
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
          /^(APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|USERPROFILE|TEMP|TMP|KCODER_HOME|KCODER_CONFIG_DIR)$/i.test(name))),
        SystemRoot: systemRoot,
        PATH: win32.join(systemRoot, 'System32'),
        PSModulePath: win32.join(powershell, 'Modules'),
        KCODER_UPDATE_CURRENT_EXE: currentExecutable,
        KCODER_UPDATE_INSTALLER_EXE: installer,
        KCODER_UPDATE_EXPECTED_SHA256: expectedSha256,
        KCODER_UPDATE_SIGNER_SHA256: signerSha256 ?? '',
        KCODER_UPDATE_VERSION: proof ? updateVersion : '',
        KCODER_UPDATE_PROOF: proof ?? '',
        KCODER_UPDATE_OWNER_PID: String(ownerPid),
        KCODER_UPDATE_LANGUAGE: language === 'zh' ? 'zh' : 'en',
      },
      detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });

  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let ready = false;
    let granted = false;
    let settled = false;
    const timeout = setTimeout(() => finish(failure()), 90_000);
    function cancel() { finish(failure()); }
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', cancel);
      lines.close();
      if (error && ready && !granted && child.stdin.writable) {
        // Give the verifier an empty answer and let it release the file lock in
        // finally. Killing only the console host can strand a blocked ReadLine.
        const cleanup = setTimeout(() => {
          child.kill();
          reject(error);
        }, 3_000);
        child.once('close', () => { clearTimeout(cleanup); reject(error); });
        child.stdin.write('\r');
        return;
      }
      child.stdout.destroy();
      if (error) {
        // Withhold the commit if verification or ownership failed. The helper
        // can only install after observing this exact Studio instance exit.
        child.stdin.end();
        child.kill();
        reject(error);
      } else {
        child.stdin.end();
        child.unref();
        resolve();
      }
    }
    child.on('error', cancel);
    child.stdin.on('error', cancel);
    // readline forwards pipe errors until it closes. Keep the stream covered
    // while a refused verifier releases its lock after the reader closes.
    lines.on('error', cancel);
    lines.once('close', cancel);
    child.stdout.on('error', cancel);
    child.once('close', cancel);
    signal?.addEventListener('abort', cancel, { once: true });
    lines.on('line', raw => {
      if (settled) return;
      // Headless conhost sends VT setup sequences and echoes the submitted line.
      // Node's VT filter can leave a localized window title in the first frame.
      const line = stripVTControlCharacters(raw.replace(/\x1b\]0;[^\x07\x1b]*(?:\x07|\x1b\\)/g, '')).trim();
      if (!line || (granted && line === 'install')) return;
      if (line === 'ready' && !granted) {
        ready = true;
        try { authorize(); } catch (error) { finish(error); return; }
        if (settled) return;
        granted = true;
        // Closing the input early closes the pseudoconsole before its acknowledgement.
        child.stdin.write('install\r');
      } else if (line === 'scheduled' && granted) {
        finish();
      } else {
        finish(failure());
      }
    });
    if (signal?.aborted) cancel();
  });
}
