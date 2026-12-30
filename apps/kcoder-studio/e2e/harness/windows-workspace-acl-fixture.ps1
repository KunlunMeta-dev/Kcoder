param(
    [Parameter(Mandatory=$true)][ValidateSet("deny-write", "deny-read", "restore")][string]$Mode,
    [Parameter(Mandatory=$true)][string]$FixtureRoot,
    [Parameter(Mandatory=$true)][string]$FileName
)
$ErrorActionPreference = "Stop"
if ($FixtureRoot -cne $env:KCODER_E2E_ORDINARY_ROOT -or $FixtureRoot -notmatch '^D:\\kcoder-installer-[a-f0-9-]{36}\\fixture$') {
    throw "Unexpected workspace ACL fixture owner"
}
if ([IO.Path]::GetFileName($FileName) -cne $FileName -or $FileName -match '[:*?"<>|]') {
    throw "Unexpected workspace ACL fixture file"
}
$state = Join-Path $FixtureRoot 'state'
$workspace = Join-Path $state 'workspace'
$folder = Join-Path $workspace 'acl-boundary'
$leaf = Join-Path $folder $FileName
$snapshot = Join-Path $state 'owned-acl-state.json'
foreach ($path in @($FixtureRoot, $state, $workspace, $folder, $leaf)) {
    $item = Get-Item -LiteralPath $path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Unexpected workspace ACL fixture link"
    }
}
$section = [Security.AccessControl.AccessControlSections]::Access
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
function Read-OwnAcl([string]$Path) {
    $acl = Get-Acl -LiteralPath $Path
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $sid.Value) {
        throw "Workspace ACL fixture owner differs"
    }
    return $acl
}
function Deny-Access([string]$Path, [Security.AccessControl.FileSystemRights]$Rights) {
    $acl = Read-OwnAcl $Path
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, $Rights, [Security.AccessControl.AccessControlType]::Deny)
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $Path -AclObject $acl
    $applied = Read-OwnAcl $Path
    $present = @($applied.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]) | Where-Object {
        $_.IdentityReference.Value -ceq $sid.Value -and $_.AccessControlType -eq 'Deny' -and
        ($_.FileSystemRights -band $Rights) -eq $Rights
    })
    if ($present.Count -eq 0) { throw "Workspace ACL fixture deny not observed" }
}
function Restore-Access([string]$Path, [string]$Sddl, [Security.AccessControl.FileSystemRights]$Rights) {
    $acl = Read-OwnAcl $Path
    if ($Rights -ne 0) {
        $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, $Rights, [Security.AccessControl.AccessControlType]::Deny)
        $acl.RemoveAccessRuleSpecific($rule)
        Set-Acl -LiteralPath $Path -AclObject $acl
    }
    if ((Read-OwnAcl $Path).GetSecurityDescriptorSddlForm($section) -cne $Sddl) {
        throw "Workspace ACL fixture DACL restoration differs"
    }
}
$rights = [Security.AccessControl.FileSystemRights]
$deniedFolderWrites = $rights::WriteData -bor $rights::AppendData -bor $rights::DeleteSubdirectoriesAndFiles
$deniedFileWrites = $rights::WriteData -bor $rights::AppendData -bor $rights::Delete
if ($Mode -eq "restore") {
    $record = [IO.File]::ReadAllText($snapshot, [Text.UTF8Encoding]::new($false, $true)) | ConvertFrom-Json
    if ($record.file -cne $FileName -or $record.actor -cne $sid.Value) {
        throw "Workspace ACL fixture receipt differs"
    }
    if ($record.mode -eq 'deny-write') {
        Restore-Access $folder $record.folder $deniedFolderWrites
        Restore-Access $leaf $record.leaf $deniedFileWrites
    } elseif ($record.mode -eq 'deny-read') {
        Restore-Access $folder $record.folder 0
        Restore-Access $leaf $record.leaf ($rights::ReadData)
    } else {
        throw "Workspace ACL fixture receipt mode differs"
    }
    Remove-Item -LiteralPath $snapshot -Force
    '{"restored":true}'
} else {
    if (Test-Path -LiteralPath $snapshot) { throw "Workspace ACL fixture change is already pending" }
    $record = @{
        file=$FileName; actor=$sid.Value; mode=$Mode
        folder=(Read-OwnAcl $folder).GetSecurityDescriptorSddlForm($section)
        leaf=(Read-OwnAcl $leaf).GetSecurityDescriptorSddlForm($section)
    } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($snapshot, $record)
    if ($Mode -eq "deny-write") {
        Deny-Access $folder $deniedFolderWrites
        Deny-Access $leaf $deniedFileWrites
    } else {
        Deny-Access $leaf ($rights::ReadData)
    }
    '{"applied":true}'
}
