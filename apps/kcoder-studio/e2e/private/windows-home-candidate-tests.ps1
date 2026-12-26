param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Owner)
$ErrorActionPreference='Stop'
if([IO.File]::ReadAllText((Join-Path $Root 'owner.txt')) -ne $Owner){throw 'Candidate owner mismatch'}
$env:TEMP=Join-Path $Root 'tmp';$env:TMP=$env:TEMP
$node=(Get-Command node.exe -CommandType Application).Source
$arguments=@('--test','desktop/windows-profile-startup.test.mjs','desktop/windows-startup-data.test.mjs','src/windows-current-identity.test.mjs')
$p=[Diagnostics.Process]::new()
$p.StartInfo.FileName=$node
$p.StartInfo.Arguments=$arguments -join ' '
$p.StartInfo.WorkingDirectory=$Root
$p.StartInfo.UseShellExecute=$false
$p.StartInfo.CreateNoWindow=$true
$p.StartInfo.RedirectStandardOutput=$true
$p.StartInfo.RedirectStandardError=$true
if(!$p.Start()){throw 'Source test process did not start'}
$output=$p.StandardOutput.ReadToEndAsync()
$errors=$p.StandardError.ReadToEndAsync()
[IO.File]::WriteAllText((Join-Path $Root 'node.pid'),[string]$p.Id)
[IO.File]::WriteAllText((Join-Path $Root 'node.created'),[string](Get-CimInstance Win32_Process -Filter "ProcessId=$($p.Id)").CreationDate.ToUniversalTime().Ticks)
$p.WaitForExit()
$utf8=[Text.UTF8Encoding]::new($false)
[IO.File]::WriteAllText((Join-Path $Root 'stdout.log'),$output.GetAwaiter().GetResult(),$utf8)
[IO.File]::WriteAllText((Join-Path $Root 'stderr.log'),$errors.GetAwaiter().GetResult(),$utf8)
$code=$p.ExitCode
$p.Dispose()
exit $code
