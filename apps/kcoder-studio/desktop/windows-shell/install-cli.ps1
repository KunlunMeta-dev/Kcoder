param(
    [string]$InstallDir,
    [ValidateSet('Install', 'Uninstall')][string]$Mode = 'Install',
    [ValidateSet('User', 'Machine')][string]$Scope = 'User'
)
$ErrorActionPreference = 'Stop'

function Get-KCoderPathIdentity([string]$Value) {
    $expanded = [Environment]::ExpandEnvironmentVariables($Value.Trim().Trim('"'))
    try { return [IO.Path]::GetFullPath($expanded).TrimEnd('\').ToUpperInvariant() }
    catch { return $expanded.TrimEnd('\').ToUpperInvariant() }
}

function Assert-KCoderPathValue {
    param(
        [Microsoft.Win32.RegistryKey]$Key,
        [string]$Expected,
        [Microsoft.Win32.RegistryValueKind]$Kind
    )
    $observed = $Key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if ($observed -isnot [string] -or $observed -cne $Expected -or $Key.GetValueKind('Path') -ne $Kind) {
        throw 'KCoder CLI PATH verification failed; check the selected installation scope'
    }
}

function Update-KCoderCliPath {
    param(
        [Parameter(Mandatory=$true)][string]$Directory,
        [Parameter(Mandatory=$true)][ValidateSet('Install', 'Uninstall')][string]$Action,
        [Parameter(Mandatory=$true)][Microsoft.Win32.RegistryKey]$EnvironmentKey,
        [Parameter(Mandatory=$true)][Microsoft.Win32.RegistryKey]$OwnershipKey
    )
    $bin = [IO.Path]::GetFullPath((Join-Path $Directory 'resources\bin'))
    if ($Action -eq 'Install' -and !(Test-Path -LiteralPath (Join-Path $bin 'kcoder.exe') -PathType Leaf)) {
        throw 'The bundled KCoder CLI executable is missing'
    }
    if ($bin.Contains(';') -or [Environment]::ExpandEnvironmentVariables($bin) -cne $bin) {
        throw 'The installation directory cannot be represented as a single literal PATH entry'
    }
    $identity = Get-KCoderPathIdentity $bin
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $ownerName = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($identity))).Replace('-', '') }
    finally { $sha.Dispose() }

    $rawOption = [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames
    $existing = $EnvironmentKey.GetValueNames() -contains 'Path'
    $raw = $EnvironmentKey.GetValue('Path', '', $rawOption)
    if ($raw -isnot [string]) { throw 'PATH is not a string; leaving it unchanged' }
    $kind = if ($existing) { $EnvironmentKey.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
    $entries = @($raw.Split([char]';'))
    $owner = $OwnershipKey.GetValue($ownerName, $null, $rawOption)
    $owned = $owner -is [string] -and $owner -ceq $identity
    $changed = $false
    if ($Action -eq 'Install') {
        $present = @($entries | Where-Object { $_ -and (Get-KCoderPathIdentity $_) -eq $identity }).Count -gt 0
        if ($present) {
            # Verify a manual or previous registration without claiming or reordering it.
            Assert-KCoderPathValue $EnvironmentKey $raw $kind
        } else {
            if ($null -ne $owner -and !$owned) { throw 'Unrecognized CLI PATH ownership record; leaving it unchanged' }
            $updated = if ($raw) { "$bin;$raw" } else { $bin }
            if ($updated.Length -gt 32760) { throw 'PATH is too long; CLI registration was not changed' }
            if ($existing) { Assert-KCoderPathValue $EnvironmentKey $raw $kind }
            elseif ($EnvironmentKey.GetValueNames() -contains 'Path') { throw 'PATH changed during CLI registration' }
            $EnvironmentKey.SetValue('Path', $updated, $kind)
            try {
                Assert-KCoderPathValue $EnvironmentKey $updated $kind
                $OwnershipKey.SetValue($ownerName, $identity, [Microsoft.Win32.RegistryValueKind]::String)
                if ($OwnershipKey.GetValue($ownerName, '', $rawOption) -cne $identity) {
                    throw 'KCoder CLI PATH ownership verification failed'
                }
            } catch {
                # Roll back only our exact value. Never replace concurrent manual edits.
                if ($EnvironmentKey.GetValue('Path', $null, $rawOption) -ceq $updated -and $EnvironmentKey.GetValueKind('Path') -eq $kind) {
                    if ($existing) { $EnvironmentKey.SetValue('Path', $raw, $kind) }
                    else { $EnvironmentKey.DeleteValue('Path', $false) }
                }
                throw
            }
            $changed = $true
        }
    } elseif ($owned) {
        # Only one literal entry was inserted. Preserve subsequently added aliases and duplicates.
        $remaining = [Collections.Generic.List[string]]::new()
        foreach ($entry in $entries) {
            if (!$changed -and $entry -ieq $bin) { $changed = $true }
            else { $remaining.Add($entry) }
        }
        if ($changed) {
            Assert-KCoderPathValue $EnvironmentKey $raw $kind
            $updated = $remaining -join ';'
            $EnvironmentKey.SetValue('Path', $updated, $kind)
            Assert-KCoderPathValue $EnvironmentKey $updated $kind
        }
        $OwnershipKey.DeleteValue($ownerName, $false)
    }
    # Repair may follow an interrupted install whose PATH was written but never broadcast.
    [pscustomobject]@{ Changed = $changed; RefreshEnvironment = ($changed -or $Action -eq 'Install'); PathEntry = $bin; Action = $Action }
}

if ($MyInvocation.InvocationName -ne '.') {
    if (!$InstallDir) { throw 'InstallDir is required' }
    $registry = if ($Scope -eq 'Machine') { [Microsoft.Win32.Registry]::LocalMachine } else { [Microsoft.Win32.Registry]::CurrentUser }
    $environmentPath = if ($Scope -eq 'Machine') { 'SYSTEM\CurrentControlSet\Control\Session Manager\Environment' } else { 'Environment' }
    $environmentKey = $registry.CreateSubKey($environmentPath)
    $ownershipKey = $null
    try {
        $ownershipKey = $registry.CreateSubKey('Software\KunlunMeta\KCoder Studio\CliPathOwners')
        $result = Update-KCoderCliPath -Directory $InstallDir -Action $Mode -EnvironmentKey $environmentKey -OwnershipKey $ownershipKey
    } finally {
        if ($ownershipKey) { $ownershipKey.Dispose() }
        $environmentKey.Dispose()
    }
    if ($result.RefreshEnvironment) {
        Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class KCoderCliPathNotify {
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr parameter,
        string text, uint flags, uint timeout, out UIntPtr result);
}
'@
        $notification = [UIntPtr]::Zero
        [KCoderCliPathNotify]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero,
            'Environment', 2, 5000, [ref]$notification) | Out-Null
    }
    Write-Output "KCoder CLI $Mode complete. Restart your terminal to refresh PATH."
}
