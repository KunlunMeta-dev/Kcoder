param([Parameter(Mandatory=$true)][string]$Config)
$ErrorActionPreference='Stop'
$c=Get-Content -Raw -LiteralPath $Config -Encoding UTF8 | ConvertFrom-Json
$root=[IO.Path]::GetFullPath($c.root)
if([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Config)) -ne $root){throw 'QA config is outside its owned root'}
if((Get-Content -LiteralPath (Join-Path $root 'owner.txt') -Raw) -ne $c.owner){throw 'QA owner mismatch'}
$env:KCODER_CONFIG_DIR=Join-Path $root 'home'
$env:KCODER_STUDIO_DATA_DIR=Join-Path $root 'profile'
$env:KCODER_STUDIO_DESKTOP_USER_DATA_DIR=$env:KCODER_STUDIO_DATA_DIR
$env:KCODER_STUDIO_WORKSPACE=Join-Path $root 'workspace'
$env:KCODER_STUDIO_SERVERS_FILE=Join-Path $root 'servers.json'
$env:KCODER_MAX_RETRIES='0';$env:KCODER_MAX_TOKENS='512';$env:KCODER_MAX_DURATION_SECS='90'
$env:TEMP=Join-Path $root 'tmp';$env:TMP=$env:TEMP
$servers=@(@{id='local';label='Windows 2.0.27 QA';transport='local';command=(Join-Path $c.install 'resources\bin\kcoder.exe');workspace=$env:KCODER_STUDIO_WORKSPACE})
[IO.File]::WriteAllText($env:KCODER_STUDIO_SERVERS_FILE,(ConvertTo-Json -InputObject $servers -Depth 5),[Text.UTF8Encoding]::new($false))
$arguments=@('--remote-debugging-address=127.0.0.1','--remote-debugging-port=0')
if($c.openWorkspace){
  $workspace=[IO.Path]::GetFullPath($c.openWorkspace)
  if(!$workspace.StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'CLI workspace is outside QA root'}
  $arguments+=@('--open-workspace',('"'+$workspace+'"'),'--workspace-label','QA-CLI-open','--workspace-server','local')
}
$p=Start-Process -FilePath (Join-Path $c.install 'kcoder-studio.exe') -ArgumentList $arguments -WorkingDirectory $env:KCODER_STUDIO_WORKSPACE -RedirectStandardOutput (Join-Path $root 'stdout.log') -RedirectStandardError (Join-Path $root 'stderr.log') -PassThru
[IO.File]::WriteAllText((Join-Path $root 'host.pid'),[string]$p.Id)
[IO.File]::WriteAllText((Join-Path $root 'host.created'),[string](Get-CimInstance Win32_Process -Filter "ProcessId=$($p.Id)").CreationDate.ToUniversalTime().Ticks)
$p.WaitForExit()
