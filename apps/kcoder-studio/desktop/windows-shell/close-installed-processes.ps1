param(
    [string]$InstallDir,
    [ValidateSet('Inspect', 'Close')][string]$Mode = 'Inspect',
    [ValidateSet('User', 'Machine', 'Directory')][string]$Scope = 'User',
    [string]$AppGuid = 'dde41fb5-2370-5338-807d-3f5c37c73fa3',
    [int]$InstallerPid = 0,
    [ValidateRange(1, 20)][int]$WaitSeconds = 5,
    [switch]$RequireReadableLaunchPath
)
$ErrorActionPreference = 'Stop'

function Test-KCoderLaunchPathAccess([string]$Path) {
    if (!('KcoderInstallLaunchPath' -as [type])) {
        Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class KcoderInstallLaunchPath {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern uint GetFullPathNameW(string path, uint capacity, StringBuilder buffer, IntPtr filePart);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern uint GetFileAttributesW(string path);

    public static bool HasDeniedAncestor(string path) {
        if (path.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) path = @"\\" + path.Substring(8);
        else if (path.StartsWith(@"\\?\", StringComparison.Ordinal)) path = path.Substring(4);
        var buffer = new StringBuilder(32768);
        uint length = GetFullPathNameW(path, (uint)buffer.Capacity, buffer, IntPtr.Zero);
        if (length == 0 || length >= buffer.Capacity) return false;
        string directory = buffer.ToString().TrimEnd('\\');
        string prefix = @"\\?\";
        int root = 3;
        if (directory.StartsWith(@"\\", StringComparison.Ordinal)) {
            if (directory.StartsWith(@"\\.\", StringComparison.Ordinal)) return false;
            int server = directory.IndexOf('\\', 2);
            int share = server < 0 ? -1 : directory.IndexOf('\\', server + 1);
            if (share < 0) return false;
            root = share + 1;
            prefix = @"\\?\UNC\";
            directory = directory.Substring(2);
            root -= 2;
        } else if (directory.Length < root || directory[1] != ':') return false;

        int end = directory.IndexOf('\\', root);
        while (true) {
            string current = end < 0 ? directory : directory.Substring(0, end);
            if (GetFileAttributesW(prefix + current) == 0xffffffff) {
                // An uncreated suffix is normal. Other problems belong to the
                // ordinary installer checks, rather than a misleading ACL error.
                return Marshal.GetLastWin32Error() == 5;
            }
            if (end < 0) return false;
            end = directory.IndexOf('\\', end + 1);
        }
    }
}
"@
    }
    return -not [KcoderInstallLaunchPath]::HasDeniedAncestor($Path)
}

function Get-KCoderNormalizedPath([string]$Value) {
    if (!$Value) { return $null }
    $path = $Value.Trim('"')
    # Native services may report the same image with a verbatim DOS/UNC prefix.
    if ($path.StartsWith('\\?\UNC\', [StringComparison]::OrdinalIgnoreCase)) {
        $path = '\\' + $path.Substring(8)
    } elseif ($path.StartsWith('\\?\', [StringComparison]::OrdinalIgnoreCase) -and $path.Length -gt 6 -and $path[5] -eq ':') {
        $path = $path.Substring(4)
    }
    if (![IO.Path]::IsPathRooted($path)) { return $null }
    return [IO.Path]::GetFullPath($path).TrimEnd('\')
}
function Test-KCoderImageRoot([string]$Image, [string[]]$Roots) {
    $path = Get-KCoderNormalizedPath $Image
    if (!$path) { return $false }
    foreach ($directory in $Roots) {
        if ([String]::Equals($path, (Join-Path $directory 'kcoder-studio.exe'), [StringComparison]::OrdinalIgnoreCase)) { return $true }
        if ($path.StartsWith(($directory + '\resources\'), [StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    return $false
}
function Get-KCoderCreationIdentity($Process) {
    if (!$Process.CreationDate) { throw 'Process creation identity unavailable' }
    return $Process.CreationDate.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture)
}
function Get-KCoderProcessOwner($Process) {
    try {
        $owner = Invoke-CimMethod -InputObject $Process -MethodName GetOwnerSid -ErrorAction Stop
        if ($owner.ReturnValue -eq 0) { return [string]$owner.Sid }
    } catch {}
    return $null
}
function Get-KCoderProcessById([int]$ProcessId) {
    $instances = @(Get-CimInstance Win32_Process -Filter ('ProcessId=' + $ProcessId) -ErrorAction Stop)
    if ($instances.Count -gt 1) { throw 'Process query returned an ambiguous identity' }
    return $instances | Select-Object -First 1
}
function Get-KCoderConfirmedProcessOwner($Process) {
    $owner = Get-KCoderProcessOwner $Process
    if (![string]::IsNullOrWhiteSpace($owner)) { return $owner }
    # Win32_Process can disappear after enumeration, before GetOwnerSid.
    $current = Get-KCoderProcessById ([int]$Process.ProcessId)
    if (!$current -or (Get-KCoderCreationIdentity $current) -ne (Get-KCoderCreationIdentity $Process)) {
        return $null
    }
    throw 'Process owner identity could not be verified'
}
function Get-KCoderInstallRoots([string]$Requested, [string]$Guid, [string]$InstallScope) {
    if ($Guid -notmatch '^[a-fA-F0-9-]{36}$') { throw 'Invalid application registration identity' }
    $paths = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    if ($Requested) { [void]$paths.Add((Get-KCoderNormalizedPath $Requested)) }
    $hives = switch ($InstallScope) {
        'Machine' { 'HKLM:', 'HKCU:' }
        'User' { 'HKCU:' }
    }
    foreach ($hive in $hives) {
        $registryHive = if ($hive -eq 'HKLM:') { [Microsoft.Win32.RegistryHive]::LocalMachine } else { [Microsoft.Win32.RegistryHive]::CurrentUser }
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($registryHive, [Microsoft.Win32.RegistryView]::Registry64)
        $registered = $null
        try {
            $registered = $base.OpenSubKey('Software\' + $Guid)
            if ($registered) {
                $location = [string]$registered.GetValue('InstallLocation', '')
                if ($location) { [void]$paths.Add((Get-KCoderNormalizedPath $location)) }
            }
        } finally { if ($registered) { $registered.Dispose() }; $base.Dispose() }
    }
    $roots = @()
    foreach ($directory in $paths) {
        if (!$directory) { continue }
        if ([String]::Equals($directory, [IO.Path]::GetPathRoot($directory).TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) { throw 'An installation volume root is unsafe' }
        if (!(Test-Path -LiteralPath (Join-Path $directory 'kcoder-studio.exe') -PathType Leaf) -and !(Test-Path -LiteralPath (Join-Path $directory 'resources\bin\kcoder.exe') -PathType Leaf)) { continue }
        # Executable roots establish ownership; a raw shared directory prefix does not.
        $roots += $directory
    }
    return $roots
}
function Get-KCoderExcludedProcesses([int]$CallerPid) {
    $excluded = [Collections.Generic.HashSet[int]]::new()
    foreach ($start in @($PID, $CallerPid)) {
        $cursor = $start
        for ($depth = 0; $depth -lt 32 -and $cursor -gt 0; $depth++) {
            if (!$excluded.Add($cursor)) { break }
            $parent = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $cursor) -ErrorAction Stop
            if (!$parent) { break }
            $cursor = [int]$parent.ParentProcessId
        }
    }
    return ,$excluded
}
function Get-KCoderOwnedProcessSnapshot([string[]]$Roots, [string]$CurrentSid, $Excluded) {
    $all = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    $selected = @{}
    foreach ($process in $all) {
        $processId = [int]$process.ProcessId
        if ($Excluded.Contains($processId) -or !(Test-KCoderImageRoot $process.ExecutablePath $Roots)) { continue }
        $owner = Get-KCoderConfirmedProcessOwner $process
        if ($owner -ne $CurrentSid) { continue }
        $selected[$processId] = @{ pid=$processId; parent=[int]$process.ParentProcessId; path=[string]$process.ExecutablePath; created=(Get-KCoderCreationIdentity $process); depth=0 }
    }
    # System-path terminal shells belong only through a currently captured native
    # installation parent, the same SID and non-older process creation identity.
    for ($depth = 1; $depth -le 32; $depth++) {
        $added = $false
        foreach ($process in $all) {
            $processId = [int]$process.ProcessId
            if ($selected.ContainsKey($processId) -or $Excluded.Contains($processId)) { continue }
            $parent = $selected[[int]$process.ParentProcessId]
            if (!$parent) { continue }
            $created = Get-KCoderCreationIdentity $process
            if ([long]$created -lt [long]$parent.created) { continue }
            $owner = Get-KCoderConfirmedProcessOwner $process
            if ($owner -ne $CurrentSid) { continue }
            $selected[$processId] = @{ pid=$processId; parent=[int]$process.ParentProcessId; path=[string]$process.ExecutablePath; created=$created; depth=($parent.depth+1) }
            $added = $true
        }
        if (!$added) { break }
    }
    return @($selected.Values)
}
function Test-KCoderSameProcess($Captured, [string]$CurrentSid) {
    # Only a successful empty query proves absence. CIM/permission/provider
    # failures are unknown and must abort cleanup instead of certifying exit.
    $current = Get-KCoderProcessById $Captured.pid
    if (!$current) { return $false }
    if ((Get-KCoderCreationIdentity $current) -ne $Captured.created) { return $false }
    if ([string]::IsNullOrWhiteSpace([string]$current.ExecutablePath)) { throw 'Process image identity could not be verified' }
    $owner = Get-KCoderConfirmedProcessOwner $current
    return $owner -eq $CurrentSid -and [String]::Equals([string]$current.ExecutablePath, $Captured.path, [StringComparison]::OrdinalIgnoreCase)
}
function Close-KCoderOwnedProcesses($Captured, [string]$CurrentSid, [int]$GraceSeconds) {
    foreach ($entry in $Captured) {
        if (!(Test-KCoderSameProcess $entry $CurrentSid)) { continue }
        try { $process = [Diagnostics.Process]::GetProcessById($entry.pid); [void]$process.CloseMainWindow(); $process.Dispose() } catch {}
    }
    $deadline = [DateTime]::UtcNow.AddSeconds($GraceSeconds)
    do {
        $remaining = @($Captured | Where-Object { Test-KCoderSameProcess $_ $CurrentSid })
        if (!$remaining.Count) { return $true }
        Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $deadline)
    foreach ($entry in @($remaining | Sort-Object depth -Descending)) {
        if (Test-KCoderSameProcess $entry $CurrentSid) { Stop-Process -Id $entry.pid -Force -ErrorAction SilentlyContinue }
    }
    $deadline = [DateTime]::UtcNow.AddSeconds(5)
    do {
        $remaining = @($Captured | Where-Object { Test-KCoderSameProcess $_ $CurrentSid })
        if (!$remaining.Count) { return $true }
        Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $deadline)
    return $false
}
function Get-KCoderScheduledTaskFolder {
    $service = New-Object -ComObject 'Schedule.Service'
    $service.Connect()
    return $service.GetFolder('\')
}
function Test-KCoderOwnedScheduledTask($Task, [string[]]$Roots, [string]$CurrentSid) {
    if ($Task.Name -notmatch '^KCoder-Channel-[a-f0-9]{64}$') { return $false }
    $definition = $Task.Definition
    if ($definition.RegistrationInfo.Description -cnotmatch '^kcoder-native-user-service-v1:[a-f0-9]{64}$') { return $false }
    $sid = [string]$definition.Principal.UserId
    if ($sid -notmatch '^S-1-') {
        try { $sid = ([Security.Principal.NTAccount]::new($sid)).Translate([Security.Principal.SecurityIdentifier]).Value }
        catch { return $false }
    }
    if ($sid -cne $CurrentSid -or $definition.Principal.LogonType -ne 3 -or $definition.Principal.RunLevel -ne 0) { return $false }
    if ($definition.Actions.Count -ne 1) { return $false }
    $action = $definition.Actions.Item(1)
    return $action.Type -eq 0 -and (Test-KCoderImageRoot $action.Path $Roots)
}
function Get-KCoderActiveInstallationTasks([string[]]$Roots, [string]$CurrentSid, $Folder) {
    if (!$Roots.Count) { return @() }
    if (!$Folder) { $Folder = Get-KCoderScheduledTaskFolder }
    return @($Folder.GetTasks(1) | Where-Object { (Test-KCoderOwnedScheduledTask $_ $Roots $CurrentSid) -and $_.State -in @(2, 4) })
}
function Stop-KCoderInstallationTasks([string[]]$Roots, [string]$CurrentSid, $Folder) {
    if (!$Roots.Count) { return }
    if (!$Folder) { $Folder = Get-KCoderScheduledTaskFolder }
    foreach ($task in @(Get-KCoderActiveInstallationTasks $Roots $CurrentSid $Folder)) {
        $originalXml = [string]$task.Xml
        $current = $Folder.GetTask($task.Name)
        if (!(Test-KCoderOwnedScheduledTask $current $Roots $CurrentSid) -or [string]$current.Xml -cne $originalXml) {
            throw 'Owned installation task definition changed during upgrade'
        }
        if ($current.State -notin @(2, 4)) { continue }
        # Stop through the scheduler before terminating processes. Killing only
        # its child image can activate the task's RestartOnFailure policy.
        # The registration, triggers, enabled state and private data are retained.
        try { [void]$current.Stop(0) } catch {
            $failure = $_.Exception
            while ($failure.InnerException) { $failure = $failure.InnerException }
            # SCHED_E_TASK_NOT_RUNNING is already the requested terminal state.
            if ($failure.HResult -ne -2147216629) { throw }
        }
    }
}
function Close-KCoderInstallationProcesses([object[]]$Captured, [string[]]$Roots, [string]$CurrentSid, $Excluded, [int]$GraceSeconds) {
    Stop-KCoderInstallationTasks $Roots $CurrentSid
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    for ($attempt = 0; $attempt -lt 3; $attempt++) {
        if ($Captured.Count) {
            foreach ($entry in $Captured) { [void]$seen.Add(([string]$entry.pid + ':' + [string]$entry.created)) }
            if (!(Close-KCoderOwnedProcesses $Captured $CurrentSid $GraceSeconds)) { return $null }
        }
        Start-Sleep -Milliseconds 250
        $Captured = @(Get-KCoderOwnedProcessSnapshot $Roots $CurrentSid $Excluded)
        if (!$Captured.Count) {
            Start-Sleep -Milliseconds 250
            $Captured = @(Get-KCoderOwnedProcessSnapshot $Roots $CurrentSid $Excluded)
            if (!$Captured.Count) {
                $activeTasks = @(Get-KCoderActiveInstallationTasks $Roots $CurrentSid)
                if (!$activeTasks.Count) { return $seen.Count }
                return $null
            }
        }
    }
    return $null
}

if ($MyInvocation.InvocationName -ne '.') {
    try {
        if ($RequireReadableLaunchPath -and !(Test-KCoderLaunchPathAccess $InstallDir)) {
            Write-Output 'KCODER_INSTALL_LAUNCH_PATH_ACCESS_DENIED'
            exit 21
        }
        $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $roots = @(Get-KCoderInstallRoots $InstallDir $AppGuid $Scope)
        $excluded = Get-KCoderExcludedProcesses $InstallerPid
        $captured = @(Get-KCoderOwnedProcessSnapshot $roots $currentSid $excluded)
        if ($Mode -eq 'Inspect') {
            $activeTasks = @(Get-KCoderActiveInstallationTasks $roots $currentSid)
            Write-Output ('KCODER_OWNED_PROCESS_COUNT=' + $captured.Count)
            Write-Output ('KCODER_OWNED_TASK_COUNT=' + $activeTasks.Count)
            if ($captured.Count -or $activeTasks.Count) { exit 10 }
            exit 0
        }
        $closed = Close-KCoderInstallationProcesses $captured $roots $currentSid $excluded $WaitSeconds
        if ($null -eq $closed) {
            Write-Output 'KCODER_OWNED_INSTALLATION_STILL_ACTIVE'
            exit 10
        }
        Write-Output ('KCODER_OWNED_PROCESSES_CLOSED=' + $closed)
        exit 0
    } catch {
        Write-Output 'KCODER_PROCESS_PREFLIGHT_UNAVAILABLE'
        exit 20
    }
}
