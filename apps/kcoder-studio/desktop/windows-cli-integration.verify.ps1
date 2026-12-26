param([Parameter(Mandatory=$true)][string]$Script)
$ErrorActionPreference = 'Stop'
. $Script
$id = [Guid]::NewGuid().ToString('N')
$registryPath = "Software\KCoderCliInstallTest-$id"
$fixture = Join-Path ([IO.Path]::GetTempPath()) "kcoder-cli-fixture-$id"
$environmentKey = $null
$ownershipKey = $null
function Assert-True([bool]$Condition, [string]$Message) { if (!$Condition) { throw $Message } }
try {
    $bin = Join-Path $fixture 'Studio With Spaces\resources\bin'
    New-Item -ItemType Directory -Path $bin -Force | Out-Null
    [IO.File]::WriteAllBytes((Join-Path $bin 'kcoder.exe'), [byte[]]@(0))
    $install = Join-Path $fixture 'Studio With Spaces'
    $environmentKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("$registryPath\Environment")
    $ownershipKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("$registryPath\Owners")
    $original = '%SystemRoot%\System32;C:\Other CLI;;C:\Tail'
    $environmentKey.SetValue('Path', $original, [Microsoft.Win32.RegistryValueKind]::ExpandString)
    $apply = { param($action) Update-KCoderCliPath -Directory $install -Action $action -EnvironmentKey $environmentKey -OwnershipKey $ownershipKey }
    Assert-True ((& $apply Install).Changed) 'initial install must register CLI'
    $installed = $environmentKey.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    Assert-True ($installed -ceq "$bin;$original") 'PATH contents and expandable tokens must be preserved'
    Assert-True ($environmentKey.GetValueKind('Path') -eq [Microsoft.Win32.RegistryValueKind]::ExpandString) 'registry kind must be preserved'
    $repeated = & $apply Install
    Assert-True (!$repeated.Changed -and $repeated.RefreshEnvironment) 'repeat install must recheck and refresh without rewriting'
    Assert-True ($ownershipKey.GetValueNames().Count -eq 1) 'repair must retain one ownership record'
    $ownerName = $ownershipKey.GetValueNames()[0]
    $readbackRejected = $false
    try { Assert-KCoderPathValue $environmentKey ($installed + ';unexpected') ($environmentKey.GetValueKind('Path')) }
    catch { $readbackRejected = $_.Exception.Message -match 'verification failed' }
    Assert-True $readbackRejected 'read-back must reject unexpected PATH data'
    $environmentKey.SetValue('Path', "$installed;C:\Added Later", [Microsoft.Win32.RegistryValueKind]::ExpandString)
    Assert-True ((& $apply Uninstall).Changed) 'owned PATH must be removed on uninstall'
    Assert-True ($environmentKey.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) -ceq "$original;C:\Added Later") 'later unrelated PATH edits must survive'
    Assert-True (!(& $apply Uninstall).Changed) 'repeat uninstall must be idempotent'
    $manual = '"' + $bin.ToLowerInvariant() + '\";' + $original
    $environmentKey.SetValue('Path', $manual, [Microsoft.Win32.RegistryValueKind]::String)
    $existing = & $apply Install
    Assert-True (!$existing.Changed -and $existing.RefreshEnvironment) 'refresh case-insensitive quoted pre-existing PATH without duplication'
    Assert-True ($ownershipKey.GetValueNames().Count -eq 0) 'manual PATH must never become installer-owned'
    Assert-True (!(& $apply Uninstall).Changed) 'uninstall must not remove manually registered PATH'
    Assert-True ($environmentKey.GetValue('Path') -ceq $manual) 'manual PATH must remain byte-for-byte unchanged'
    $environmentKey.SetValue('Path', $original, [Microsoft.Win32.RegistryValueKind]::String)
    & $apply Install | Out-Null
    $environmentKey.SetValue('Path', "$bin;$manual;$bin", [Microsoft.Win32.RegistryValueKind]::String)
    Assert-True ((& $apply Uninstall).Changed) 'uninstall should release only one installer entry'
    Assert-True ($environmentKey.GetValue('Path') -ceq "$manual;$bin") 'later equivalent manual entries must survive'
    $environmentKey.SetValue('Path', $original, [Microsoft.Win32.RegistryValueKind]::String)
    $readOnly = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("$registryPath\Owners", $false)
    $rejected = $false
    try { Update-KCoderCliPath $install Install $environmentKey $readOnly | Out-Null } catch { $rejected = $true }
    finally { $readOnly.Dispose() }
    Assert-True ($rejected -and $environmentKey.GetValue('Path') -ceq $original) 'ownership write failure must leave PATH unchanged'
    $invalid = Join-Path $fixture 'Path;Separator'
    [void][IO.Directory]::CreateDirectory((Join-Path $invalid 'resources\bin'))
    [IO.File]::WriteAllBytes((Join-Path $invalid 'resources\bin\kcoder.exe'), [byte[]]@(0))
    $rejected = $false
    try { Update-KCoderCliPath $invalid Install $environmentKey $ownershipKey | Out-Null } catch { $rejected = $true }
    Assert-True ($rejected -and $environmentKey.GetValue('Path') -ceq $original) 'one installation cannot inject multiple PATH entries'
    $ownershipKey.SetValue($ownerName, 'unknown-owner')
    $rejected = $false
    try { & $apply Install | Out-Null } catch { $rejected = $true }
    Assert-True ($rejected -and $ownershipKey.GetValue($ownerName) -ceq 'unknown-owner') 'unrecognized ownership must be preserved'
    Assert-True ($environmentKey.GetValue('Path') -ceq $original) 'conflicting ownership must not change PATH'
    $ownershipKey.DeleteValue($ownerName)
    $environmentKey.DeleteValue('Path')
    Assert-True ((& $apply Install).Changed) 'missing PATH can be initialized'
    Assert-True ((& $apply Uninstall).Changed) 'initialized entry must be removable'
    $environmentKey.SetValue('Path', [byte[]]@(1,2), [Microsoft.Win32.RegistryValueKind]::Binary)
    $rejected = $false
    try { & $apply Install | Out-Null } catch { $rejected = $true }
    Assert-True $rejected 'non-string PATH must be rejected without overwriting'
    Assert-True ($environmentKey.GetValueKind('Path') -eq [Microsoft.Win32.RegistryValueKind]::Binary) 'invalid registry value must be retained'
    Write-Output 'PASS: isolated CLI install, repair refresh, read-back, rollback, manual PATH preservation and uninstall ownership'
} finally {
    if ($environmentKey) { $environmentKey.Dispose() }
    if ($ownershipKey) { $ownershipKey.Dispose() }
    [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($registryPath, $false)
    if (Test-Path -LiteralPath $fixture) { Remove-Item -LiteralPath $fixture -Recurse -Force }
}
