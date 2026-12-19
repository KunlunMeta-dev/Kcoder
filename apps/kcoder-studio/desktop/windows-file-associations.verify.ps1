param([Parameter(Mandatory=$true)][string]$Helper)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# Import definitions only. Never invoke an installation or access a real registry.
$source = Get-Content -Raw -LiteralPath $Helper
$cut = $source.IndexOf("if (`$MyInvocation.InvocationName -eq '.') { return }")
if ($cut -lt 0) { throw 'Missing registry test boundary.' }
. ([scriptblock]::Create($source.Substring(0, $cut))) -InstallDir 'X:\Synthetic' -ExecutableName 'kcoder-studio.exe' -Mode Install

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using Microsoft.Win32;
public sealed class FixtureKey {
    readonly FixtureRegistry owner;
    readonly string path;
    readonly Dictionary<string,object> values = new Dictionary<string,object>(StringComparer.OrdinalIgnoreCase);
    readonly Dictionary<string,RegistryValueKind> kinds = new Dictionary<string,RegistryValueKind>(StringComparer.OrdinalIgnoreCase);
    public FixtureKey(FixtureRegistry db,string name){owner=db;path=name;}
    public string[] GetValueNames(){return new List<string>(values.Keys).ToArray();}
    public string[] GetSubKeyNames(){return owner.Children(path);}
    public int ValueCount {get{return values.Count;}}
    public int SubKeyCount {get{return GetSubKeyNames().Length;}}
    public RegistryValueKind GetValueKind(string name){return kinds[name];}
    public object GetValue(string name,object fallback,RegistryValueOptions options){return values.ContainsKey(name)?values[name]:fallback;}
    public void SetValue(string name,object value,RegistryValueKind kind){
        if (name==owner.FailOnce){owner.FailOnce=null;throw new Exception("Synthetic write failure");}
        ++owner.Writes;values[name]=value;kinds[name]=kind;
    }
    public void DeleteValue(string name,bool fail){++owner.Writes;values.Remove(name);kinds.Remove(name);}
    public void Dispose(){}
}
public sealed class FixtureRegistry {
    readonly Dictionary<string,FixtureKey> db = new Dictionary<string,FixtureKey>(StringComparer.OrdinalIgnoreCase);
    public int Writes;
    public string FailOnce;
    public FixtureKey OpenSubKey(string path){return OpenSubKey(path,false);}
    public FixtureKey OpenSubKey(string path,bool writable){return db.ContainsKey(path)?db[path]:null;}
    public FixtureKey CreateSubKey(string path) {
        if(db.ContainsKey(path))return db[path];
        var i=path.LastIndexOf('\\');
        if(i>0)CreateSubKey(path.Substring(0,i));
        return db[path]=new FixtureKey(this,path);
    }
    public void DeleteSubKey(string path,bool fail){if(Children(path).Length>0)throw new Exception("nested");db.Remove(path);}
    public string[] Children(string path) {
        var result=new List<string>();
        foreach(var name in db.Keys)if(name.StartsWith(path+"\\",StringComparison.OrdinalIgnoreCase)){
            var rest=name.Substring(path.Length+1);
            if(!rest.Contains("\\"))result.Add(rest);
        }
        return result.ToArray();
    }
}
'@
function Check([bool]$Passed,[string]$Case) {
    if (!$Passed) { throw "Open With fixture failed: $Case" }
}
function ValueAt([string]$Path,[string]$Name) {
    return (Get-RegistryValue $Path $Name).Value
}
function Reject([scriptblock]$Action) {
    $failed = $false
    try { & $Action | Out-Null } catch { $failed = $true }
    Check $failed 'expected refusal'
}

$registry = [FixtureRegistry]::new()
$machine = [FixtureRegistry]::new()
$exe = 'X:/Test Area/kcoder-studio.exe'
$sid = 'test-only-sid'
$app = "$classes\Applications\kcoder-studio.exe"
$path = "$classes\.html"
$choice = 'Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.html\UserChoice'
$registry.CreateSubKey($choice).SetValue('ProgId','Other.Browser',$string)
$registry.CreateSubKey($path).SetValue('','Other.Default',$string)
$registry.CreateSubKey("$path\OpenWithProgids").SetValue('Other.Id','',$string)
$install = 'Software\dde41fb5-2370-5338-807d-3f5c37c73fa3'
$machine.CreateSubKey($install).SetValue('InstallLocation','X:\Test Area',$string)
Check (Test-KCoderInstallLocation $machine 'X:\Test Area') 'all-user installation selected'
Check (!(Test-KCoderInstallLocation $machine 'X:\Unrelated')) 'unowned location refused'
Check (!(Test-KCoderInstallLocation $registry 'X:\Test Area')) 'unregistered account'
$registry.CreateSubKey($install).SetValue('InstallLocation','X:\Own Studio',$string)
Check (Test-KCoderInstallLocation $registry 'X:\Own Studio') 'current-user install'
$machineWrites = $machine.Writes

$extensions = @('html','htm','md')
Update-KCoderOpenWithRegistry $registry $sid $exe Install $extensions | Out-Null
foreach ($ext in $extensions) {
    $verb = "$classes\SystemFileAssociations\.$ext\shell\KCoderStudio.Open"
    Check ((ValueAt "$verb\command" '') -ceq ('"' + $exe + '" --open-file "%1"')) "direct command $ext"
    Check ((ValueAt $verb 'MUIVerb') -like '*KCoder Studio*') "menu caption $ext"
    Check ((ValueAt $verb 'Icon') -ceq ('"' + $exe + '",0')) "menu icon $ext"
    $entry = Get-RegistryValue "$classes\.$ext\OpenWithProgids" $progId
    Check ($entry.Present -and $entry.Kind -eq $none -and $entry.Value.Length -eq 0) "candidate $ext"
    $type = Get-RegistryValue "$app\SupportedTypes" ".$ext"
    Check ($type.Present -and $type.Kind -eq $string -and $type.Value -ceq '') "type $ext"
}
Check ((ValueAt $app 'FriendlyAppName') -ceq 'KCoder Studio') 'application label'
Check ((ValueAt "$app\shell\open\command" '') -ceq ('"' + $exe + '" --open-file "%1"')) 'application command'
$writes = $registry.Writes
Update-KCoderOpenWithRegistry $registry $sid $exe Install $extensions | Out-Null
Check ($writes -eq $registry.Writes) 'repeated registration is read-only'
$legacy = "$classes\SystemFileAssociations\.html\shell\KCoderStudio.Open"
$registry.DeleteSubKey("$legacy\command",$false)
$registry.DeleteSubKey($legacy,$false)
Update-KCoderOpenWithRegistry $registry $sid $exe Install $extensions | Out-Null
Check ((ValueAt "$legacy\command" '') -ceq ('"' + $exe + '" --open-file "%1"')) 'repair previous candidate-only installation'
Reject { Update-KCoderOpenWithRegistry $registry 'other-sid' $exe Uninstall @() }
Reject { Update-KCoderOpenWithRegistry $registry $sid 'X:/Other/kcoder-studio.exe' Uninstall @() }
Update-KCoderOpenWithRegistry $registry $sid $exe Install @('html','htm','css') | Out-Null
Check (!(Get-RegistryValue "$app\SupportedTypes" '.md').Present) 'old candidate retired'
Check (Get-RegistryValue "$app\SupportedTypes" '.css').Present 'new candidate added'
Update-KCoderOpenWithRegistry $registry $sid $exe Uninstall @() | Out-Null
Check (!(RegistryKey-Exists "$classes\SystemFileAssociations\.md\shell\KCoderStudio.Open")) 'obsolete verb removed'
Check (!(RegistryKey-Exists "$classes\SystemFileAssociations\.html\shell\KCoderStudio.Open")) 'owned verb removed'
Check (!(RegistryKey-Exists $app)) 'owned application removed'
Check (!(RegistryKey-Exists $programKey)) 'owned ProgID removed'
Check ((ValueAt $choice 'ProgId') -ceq 'Other.Browser') 'explicit default preserved'
Check ((ValueAt $path '') -ceq 'Other.Default') 'fallback preserved'
Check (Get-RegistryValue "$path\OpenWithProgids" 'Other.Id').Present 'peer candidate preserved'
Check ($machineWrites -eq $machine.Writes) 'machine registry unchanged'

$registry = [FixtureRegistry]::new()
$registry.FailOnce = '.htm'
Reject { Update-KCoderOpenWithRegistry $registry $sid $exe Install $extensions }
Check (!(RegistryKey-Exists $app) -and !(RegistryKey-Exists $programKey)) 'partial install rolled back'
Check (!(Get-RegistryValue "$path\OpenWithProgids" $progId).Present) 'partial extension rolled back'
$registry.CreateSubKey($app).SetValue('FriendlyAppName','Peer',$string)
Update-KCoderOpenWithRegistry $registry $sid $exe Install $extensions | Out-Null
Check ((ValueAt $app 'FriendlyAppName') -ceq 'Peer') 'unowned application untouched'
$registry.OpenSubKey($app).DeleteValue('FriendlyAppName',$false)
$registry.DeleteSubKey($app,$false)
Update-KCoderOpenWithRegistry $registry $sid $exe Install $extensions | Out-Null
Check (Get-RegistryValue "$app\SupportedTypes" '.html').Present 'legacy ProgID can add application'
$registry.OpenSubKey("$app\shell\open\command").SetValue('','User edit',$string)
Reject { Update-KCoderOpenWithRegistry $registry $sid $exe Uninstall @() }
Check ((ValueAt "$app\shell\open\command" '') -ceq 'User edit') 'edited command preserved'
$registry = [FixtureRegistry]::new()
$verb = "$classes\SystemFileAssociations\.html\shell\KCoderStudio.Open"
$registry.FailOnce = 'Icon'
Reject { Update-KCoderOpenWithRegistry $registry $sid $exe Install @('html') }
Check (!(RegistryKey-Exists $verb)) 'failed verb rollback'
$registry.CreateSubKey("$verb\command").SetValue('','User command',$string)
Update-KCoderOpenWithRegistry $registry $sid $exe Install $extensions | Out-Null
Update-KCoderOpenWithRegistry $registry $sid $exe Uninstall @() | Out-Null
Check ((ValueAt "$verb\command" '') -ceq 'User command') 'unowned menu command preserved'
Write-Output 'IN_MEMORY_OPEN_WITH_VERIFIED'
