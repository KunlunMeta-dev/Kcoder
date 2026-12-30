param(
    [Parameter(Mandatory=$true)][string]$InstallDir,
    [Parameter(Mandatory=$true)][string]$ExecutableName,
    [Parameter(Mandatory=$true)][ValidateSet('Install', 'Repair', 'Uninstall')][string]$Mode
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$progId = 'KCoderStudio.WorkspaceFile'
$description = 'KCoder Studio Workspace File'
$ownerName = 'KCoderFileOpenOwnerV1'
$classes = 'Software\Classes'
$programKey = "$classes\$progId"
$shellKey = "$programKey\shell"
$openKey = "$shellKey\open"
$commandKey = "$openKey\command"
$none = [Microsoft.Win32.RegistryValueKind]::None
$string = [Microsoft.Win32.RegistryValueKind]::String

function Get-RegistryValue([string]$Path, [string]$Name) {
    $key = $registry.OpenSubKey($Path)
    try {
        if ($null -eq $key -or $key.GetValueNames() -notcontains $Name) {
            return @{ Present = $false; Kind = $null; Value = $null }
        }
        return @{
            Present = $true
            Kind = $key.GetValueKind($Name)
            Value = $key.GetValue($Name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        }
    } finally {
        if ($null -ne $key) { $key.Dispose() }
    }
}

function Same-RegistryValue($Left, $Right) {
    if ($Left.Present -ne $Right.Present) { return $false }
    if (!$Left.Present) { return $true }
    if ($Left.Kind -ne $Right.Kind) { return $false }
    if ($Left.Kind -eq $none) {
        return $Left.Value -is [byte[]] -and $Right.Value -is [byte[]] -and
            $Left.Value.Length -eq 0 -and $Right.Value.Length -eq 0
    }
    return $Left.Value -is [string] -and $Right.Value -is [string] -and $Left.Value -ceq $Right.Value
}

function Remove-EmptyKey([string]$Path) {
    $key = $registry.OpenSubKey($Path)
    if ($null -eq $key) { return }
    try {
        $empty = $key.ValueCount -eq 0 -and $key.SubKeyCount -eq 0
    } finally { $key.Dispose() }
    if ($empty) { $registry.DeleteSubKey($Path, $false) }
}

function RegistryKey-Exists([string]$Path) {
    $key = $registry.OpenSubKey($Path)
    if ($null -eq $key) { return $false }
    $key.Dispose()
    return $true
}

function Write-RegistryValue([string]$Path, [string]$Name, $Value) {
    $key = $registry.OpenSubKey($Path, $true)
    if ($null -eq $key -and $Value.Present) {
        $key = $registry.CreateSubKey($Path)
    }
    if ($null -eq $key) { return }
    try {
        if ($Value.Present) { $key.SetValue($Name, $Value.Value, $Value.Kind) }
        else { $key.DeleteValue($Name, $false) }
    } finally { $key.Dispose() }
}

function Set-RegistryValue([string]$Path, [string]$Name, $Before, $After) {
    if (!(Same-RegistryValue (Get-RegistryValue $Path $Name) $Before)) {
        throw 'An Open With value changed during setup.'
    }
    if (Same-RegistryValue $Before $After) { return }
    $changes.Add(@{ Path = $Path; Name = $Name; Before = $Before; After = $After })
    Write-RegistryValue $Path $Name $After
    if (!(Same-RegistryValue (Get-RegistryValue $Path $Name) $After)) {
        throw 'Unable to verify an Open With value.'
    }
}

function Checked-Extensions($Extensions, [switch]$AllowEmpty) {
    $all = @($Extensions)
    if ((!$AllowEmpty -and $all.Count -lt 1) -or $all.Count -gt 256) { throw 'Invalid Open With format list.' }
    $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($extension in $all) {
        if ($extension -isnot [string] -or $extension -cnotmatch '\A[a-z0-9]{1,20}\z' -or !$seen.Add($extension)) {
            throw 'Invalid Open With format list.'
        }
        $extension
    }
}

function Assert-ProgramKey([string]$Path, [string[]]$SubKeys, [string[]]$Names) {
    $key = $registry.OpenSubKey($Path)
    if ($null -eq $key) { throw 'KCoder Open With ownership changed.' }
    try {
        if ($key.SubKeyCount -ne $SubKeys.Count -or $key.ValueCount -ne $Names.Count) {
            throw 'KCoder Open With registration contains other values.'
        }
        foreach ($subKey in $SubKeys) {
            if ($key.GetSubKeyNames() -notcontains $subKey) { throw 'KCoder Open With ownership changed.' }
        }
        foreach ($name in $Names) {
            if ($key.GetValueNames() -notcontains $name) { throw 'KCoder Open With ownership changed.' }
        }
    } finally { $key.Dispose() }
}

function Notify-Shell {
    Add-Type -Namespace KCoder -Name OpenWithShell -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("shell32.dll")]
public static extern void SHChangeNotify(int eventId, uint flags, System.IntPtr first, System.IntPtr second);
'@
    [KCoder.OpenWithShell]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)
}

function Test-KCoderInstallLocation($BaseKey, [string]$Directory) {
    # The stable full-desktop NSIS InstallLocation, in the current or all-user scope.
    $key = $BaseKey.OpenSubKey('Software\dde41fb5-2370-5338-807d-3f5c37c73fa3', $false)
    if ($null -eq $key) { return $false }
    try {
        $path = $key.GetValue('InstallLocation', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        return $path -is [string] -and $path.TrimEnd('\') -ieq $Directory.TrimEnd('\')
    } finally { $key.Dispose() }
}

# The Open With flyout is ranked by Explorer. Register a separate classic
# verb only on supported file types, independently of the default program.
function Set-KCoderFileVerb([string]$Extension, [bool]$Enable) {
    $association = "$classes\SystemFileAssociations\.$Extension"
    $verb = "$association\shell\KCoderStudio.Open"
    $action = "$verb\command"
    $english = 'Open with KCoder Studio'
    $chinese = "$([char]0x4f7f)$([char]0x7528) KCoder Studio $([char]0x6253)$([char]0x5f00)"
    $caption = $english
    if ([Globalization.CultureInfo]::CurrentUICulture.TwoLetterISOLanguageName -eq 'zh' -or
        [Globalization.CultureInfo]::CurrentCulture.TwoLetterISOLanguageName -eq 'zh') {
        # Keep the script compatible with Windows PowerShell 5.1's ANSI file reader.
        $caption = $chinese
    }
    $values = [ordered]@{
        KCLocation = $exe
        MUIVerb = $caption
        Icon = '"' + $exe + '",0'
        MultiSelectModel = 'Single'
    }
    $observed = @{}
    $exists = RegistryKey-Exists $verb
    if ($exists) {
        # Never claim, overwrite or remove a verb another installation or user owns.
        $location = Get-RegistryValue $verb 'KCLocation'
        if (!$location.Present -or $location.Kind -ne $string -or ![string]::Equals($location.Value, $exe, [StringComparison]::OrdinalIgnoreCase)) { return }
        $existing = Get-RegistryValue $action ''
        if ($existing.Present -and ($existing.Kind -ne $string -or ![string]::Equals($existing.Value, $expectedCommand.Value, [StringComparison]::OrdinalIgnoreCase))) { return }
        foreach ($name in $values.Keys) {
            $current = Get-RegistryValue $verb $name
            $observed[$name] = $current
            if ($current.Present) {
                if ($current.Kind -ne $string) { return }
                if ($name -eq 'MUIVerb') {
                    if ($current.Value -cne $english -and $current.Value -cne $chinese) { return }
                } elseif (![string]::Equals($current.Value, $values[$name], [StringComparison]::OrdinalIgnoreCase)) { return }
            } elseif ($name -eq 'KCLocation') { return }
        }
    } elseif (!$Enable) { return }
    if ($Enable) {
        foreach ($keyPath in @($action, $verb, "$association\shell", $association)) {
            if (!(RegistryKey-Exists $keyPath)) { $cleanup.Add($keyPath) }
        }
    } else {
        Set-RegistryValue $action '' $existing $absent
    }
    foreach ($name in $values.Keys) {
        $current = Get-RegistryValue $verb $name
        $desired = @{ Present=$true; Kind=$string; Value=$values[$name] }
        $before = if ($exists) { $observed[$name] } else { $absent }
        if (!(Same-RegistryValue $current $before)) { throw 'Open With verb changed.' }
        if (!$Enable) { $desired = $absent }
        Set-RegistryValue $verb $name $current $desired
    }
    if ($Enable) {
        $beforeCommand = if ($exists) { $existing } else { $absent }
        Set-RegistryValue $action '' $beforeCommand $expectedCommand
    } else {
        Remove-EmptyKey $action
        Remove-EmptyKey $verb
    }
}

function Update-KCoderOpenWithRegistry($Registry, [string]$Sid, [string]$Exe, [string]$Mode, [string[]]$NewExtensions) {
    $changes = [System.Collections.Generic.List[object]]::new()
    $cleanup = [System.Collections.Generic.List[string]]::new()
    $application = "$classes\Applications\$([IO.Path]::GetFileName($Exe))"
    $types = "$application\SupportedTypes"
    $appCommand = "$application\shell\open\command"
    $friendly = @{ Present = $true; Kind = $string; Value = 'KCoder Studio' }
    $supported = @{ Present = $true; Kind = $string; Value = '' }
    $ownedApplication = $false
    $command = '"' + $exe + '" --open-file "%1"'
    $expectedCommand = @{ Present = $true; Kind = $string; Value = $command }
    $expectedDescription = @{ Present = $true; Kind = $string; Value = $description }
    $absent = @{ Present = $false; Kind = $null; Value = $null }
    $candidate = @{ Present = $true; Kind = $none; Value = [byte[]]@() }
    try {
        $owner = Get-RegistryValue $programKey $ownerName
        $oldExtensions = @()
        $oldCreatedOpenWith = @()
        $oldCreatedExtensions = @()
        if ($owner.Present) {
            if ($owner.Kind -ne $string -or $owner.Value.Length -gt 8192) { throw 'Invalid Open With ownership record.' }
            $receipt = ConvertFrom-Json $owner.Value
            if ($receipt.version -ne 1 -or $receipt.sid -cne $sid -or $receipt.exe -ine $exe) {
                throw 'Another installation owns the KCoder Open With registration.'
            }
            $oldExtensions = @(Checked-Extensions $receipt.extensions)
            $oldCreatedOpenWith = @(Checked-Extensions $receipt.createdOpenWith -AllowEmpty)
            $oldCreatedExtensions = @(Checked-Extensions $receipt.createdExtensions -AllowEmpty)
            foreach ($extension in ($oldCreatedOpenWith + $oldCreatedExtensions)) {
                if ($oldExtensions -notcontains $extension) { throw 'Invalid Open With ownership record.' }
            }
            Assert-ProgramKey $programKey @('shell') @('', $ownerName)
            Assert-ProgramKey $shellKey @('open') @()
            Assert-ProgramKey $openKey @('command') @()
            Assert-ProgramKey $commandKey @() @('')
            if (!(Same-RegistryValue (Get-RegistryValue $programKey '') $expectedDescription) -or
                !(Same-RegistryValue (Get-RegistryValue $commandKey '') $expectedCommand)) {
                throw 'KCoder Open With registration was changed outside the installer.'
            }
            if ($null -ne $receipt.PSObject.Properties['applicationVersion']) {
                if ($receipt.applicationVersion -ne 1) { throw 'Invalid application ownership record.' }
                Assert-ProgramKey $application @('shell', 'SupportedTypes') @('FriendlyAppName', $ownerName)
                Assert-ProgramKey "$application\shell" @('open') @()
                Assert-ProgramKey "$application\shell\open" @('command') @()
                Assert-ProgramKey $appCommand @() @('')
                Assert-ProgramKey $types @() @($oldExtensions | ForEach-Object { ".$_" })
                if (!(Same-RegistryValue (Get-RegistryValue $application 'FriendlyAppName') $friendly) -or
                    !(Same-RegistryValue (Get-RegistryValue $application $ownerName) $expectedCommand) -or
                    !(Same-RegistryValue (Get-RegistryValue $appCommand '') $expectedCommand)) {
                    throw 'The registered application was modified outside setup.'
                }
                $ownedApplication = $true
            }
        } else {
            if ($Mode -eq 'Uninstall') { return }
            $existing = $registry.OpenSubKey($programKey)
            if ($null -ne $existing) {
                $existing.Dispose()
                throw 'An unowned KCoder Open With program ID already exists.'
            }
        }
        $newCreatedOpenWith = @($oldCreatedOpenWith | Where-Object { $newExtensions -contains $_ })
        $newCreatedExtensions = @($oldCreatedExtensions | Where-Object { $newExtensions -contains $_ })
        $allExtensions = @($oldExtensions + $newExtensions | Sort-Object -Unique)
        foreach ($extension in $allExtensions) {
            $key = "$classes\.$extension\OpenWithProgids"
            $before = if ($oldExtensions -contains $extension) { $candidate } else { $absent }
            if (!(Same-RegistryValue (Get-RegistryValue $key $progId) $before)) {
                throw 'An Open With candidate was changed outside the installer.'
            }
        }
        if ($Mode -eq 'Install' -and !$owner.Present) {
            foreach ($key in @($commandKey, $openKey, $shellKey, $programKey)) { $cleanup.Add($key) }
            Set-RegistryValue $programKey '' $absent $expectedDescription
            Set-RegistryValue $commandKey '' $absent $expectedCommand
        }
        # Explorer uses SupportedTypes for its Open with cascade. Never claim an
        # unrelated Applications entry, including one created by the user.
        $manageApplication = $ownedApplication -or ($Mode -eq 'Install' -and !(RegistryKey-Exists $application))
        if ($manageApplication -and !$ownedApplication) {
            foreach ($key in @($appCommand, "$application\shell\open", "$application\shell", $types, $application)) {
                $cleanup.Add($key)
            }
            Set-RegistryValue $application $ownerName $absent $expectedCommand
            Set-RegistryValue $application 'FriendlyAppName' $absent $friendly
            Set-RegistryValue $appCommand '' $absent $expectedCommand
        }
        foreach ($extension in $allExtensions) {
            $extensionKey = "$classes\.$extension"
            $key = "$extensionKey\OpenWithProgids"
            $before = if ($oldExtensions -contains $extension) { $candidate } else { $absent }
            $after = if ($newExtensions -contains $extension) { $candidate } else { $absent }
            if ($after.Present -and !$before.Present) {
                if (!(RegistryKey-Exists $key)) {
                    $cleanup.Add($key)
                    $newCreatedOpenWith += $extension
                }
                if (!(RegistryKey-Exists $extensionKey)) {
                    $cleanup.Add($extensionKey)
                    $newCreatedExtensions += $extension
                }
            }
            Set-RegistryValue $key $progId $before $after
            Set-KCoderFileVerb $extension $after.Present
            if ($manageApplication) {
                $oldType = if ($ownedApplication -and $before.Present) { $supported } else { $absent }
                $newType = if ($after.Present) { $supported } else { $absent }
                Set-RegistryValue $types ".$extension" $oldType $newType
            }
            if (!$after.Present) {
                if ($oldCreatedOpenWith -contains $extension) { Remove-EmptyKey $key }
                if ($oldCreatedExtensions -contains $extension) { Remove-EmptyKey $extensionKey }
            }
        }
        if ($Mode -eq 'Install') {
            $receipt = [ordered]@{
                version = 1
                sid = $sid
                exe = $exe
                extensions = $newExtensions
                createdOpenWith = $newCreatedOpenWith
                createdExtensions = $newCreatedExtensions
            }
            if ($manageApplication) { $receipt['applicationVersion'] = 1 }
            $receipt = $receipt | ConvertTo-Json -Compress
            if ($receipt.Length -gt 8192) { throw 'Open With ownership record exceeds its limit.' }
            Set-RegistryValue $programKey $ownerName $owner @{ Present = $true; Kind = $string; Value = $receipt }
        } else {
            if ($ownedApplication) {
                Set-RegistryValue $appCommand '' $expectedCommand $absent
                Set-RegistryValue $application 'FriendlyAppName' $friendly $absent
                Set-RegistryValue $application $ownerName $expectedCommand $absent
                foreach ($key in @($appCommand, "$application\shell\open", "$application\shell", $types, $application)) {
                    Remove-EmptyKey $key
                }
            }
            Set-RegistryValue $commandKey '' $expectedCommand $absent
            Set-RegistryValue $programKey '' $expectedDescription $absent
            Set-RegistryValue $programKey $ownerName $owner $absent
            foreach ($key in @($commandKey, $openKey, $shellKey, $programKey)) { Remove-EmptyKey $key }
        }
        return $changes.Count -gt 0
    } catch {
        for ($index = $changes.Count - 1; $index -ge 0; $index--) {
            $change = $changes[$index]
            try {
                if (Same-RegistryValue (Get-RegistryValue $change.Path $change.Name) $change.After) {
                    Write-RegistryValue $change.Path $change.Name $change.Before
                }
            } catch { [Console]::Error.WriteLine('An Open With registry rollback was not confirmed.') }
        }
        foreach ($key in $cleanup) {
            try { Remove-EmptyKey $key } catch { }
        }
        throw
    }
}

if ($MyInvocation.InvocationName -eq '.') { return }

$registry = $null
$mutex = $null
$acquired = $false
try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if ($Mode -ne 'Uninstall' -and $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Open With candidates require a non-elevated current-user installation.'
    }
    if ($InstallDir -notmatch '\A[A-Za-z]:[\\/]' -or $ExecutableName -notmatch '\A[^\\/:"<>*?|\x00-\x1f]+\.exe\z') {
        throw 'Invalid KCoder installation path.'
    }
    $sid = $identity.User.Value
    $directory = [IO.Path]::GetFullPath($InstallDir)
    $exe = Join-Path $directory $ExecutableName
    $mutex = [Threading.Mutex]::new($false, "Local\KCoderWorkspaceOpenWith-$sid")
    $acquired = $mutex.WaitOne(10000)
    if (!$acquired) { throw 'Another KCoder Open With operation is running.' }
    $registry = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
        [Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)

    if ($Mode -eq 'Repair') {
        if ($ExecutableName -ine 'kcoder-studio.exe' -or
            (!(Test-KCoderInstallLocation $registry $directory) -and
             !(Test-KCoderInstallLocation ([Microsoft.Win32.Registry]::LocalMachine) $directory))) {
            throw 'The current Studio directory is not registered by the installer.'
        }
        $uninstaller = Get-Item -LiteralPath (Join-Path $directory "Uninstall $ExecutableName")
        if ($uninstaller.PSIsContainer -or ($uninstaller.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Invalid Studio uninstaller.'
        }
        $Mode = 'Install'
    }
    $newExtensions = @()
    if ($Mode -eq 'Install') {
        $item = Get-Item -LiteralPath $exe
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'KCoder Studio must be an installed executable.'
        }
        $manifest = Get-Item -LiteralPath (Join-Path $directory 'resources\shell\file-open-candidates.json')
        if ($manifest.Length -gt 8192 -or ($manifest.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Invalid Open With manifest.'
        }
        $manifestValue = Get-Content -LiteralPath $manifest.FullName -Raw | ConvertFrom-Json
        if ($manifestValue.version -ne 1) { throw 'Unsupported Open With manifest.' }
        $newExtensions = @(Checked-Extensions $manifestValue.extensions)
    }
    if (Update-KCoderOpenWithRegistry $registry $sid $exe $Mode $newExtensions) { Notify-Shell }
} catch {
    [Console]::Error.WriteLine('Unable to confirm the KCoder Open With operation.')
    exit 1
} finally {
    if ($null -ne $registry) { $registry.Dispose() }
    if ($acquired) { $mutex.ReleaseMutex() }
    if ($null -ne $mutex) { $mutex.Dispose() }
}
