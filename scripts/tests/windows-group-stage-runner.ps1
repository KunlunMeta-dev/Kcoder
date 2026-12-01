param(
    [Parameter(Mandatory = $true)][string]$DriverConfig,
    [Parameter(Mandatory = $true)][string]$PlanFile,
    [ValidateSet('fast', 'slow', 'host-prepare')][string]$Stage
)
$ErrorActionPreference = 'Stop'
$settings = Get-Content -LiteralPath $DriverConfig -Raw | ConvertFrom-Json
$plan = Get-Content -LiteralPath $PlanFile -Raw | ConvertFrom-Json
$runId = $settings.roundId + '-' + $Stage
$run = Join-Path $settings.controller.StateRoot ('runs/' + $runId)
New-Item -ItemType Directory -Path $run -Force | Out-Null
$arguments = @{}
foreach ($property in $settings.controller.PSObject.Properties) { $arguments[$property.Name] = $property.Value }
$arguments.Action = 'Run'
$arguments.Stage = $Stage
$arguments.RunId = $runId
$arguments.ExpectedCommit = $plan.testedCommit
$arguments.Steps = @($plan.$Stage)
$arguments.ContinueOnFailure = $true
$failed = $false
try {
    if ($Stage -eq 'host-prepare') {
        if (!$settings.host.ElectronBinary) { throw 'Host preparation requires an explicit owned Electron binary' }
        $controller = $settings.controller
        $remoteScript = $controller.WorkerStateRoot.TrimEnd('/') + '/tools/windows-group-host.ps1'
        $localScript = Join-Path $PSScriptRoot 'windows-group-host.ps1'
        & scp -q -o BatchMode=yes -o ConnectTimeout=8 $localScript ($controller.WorkerHost + ':' + $remoteScript)
        if ($LASTEXITCODE -ne 0) { throw 'Host preparation script transfer failed' }
        function Quote-HostValue([string]$Value) { "'" + $Value.Replace("'", "''") + "'" }
        $hash = (Get-FileHash -LiteralPath $localScript -Algorithm SHA256).Hash
        $code = '$ErrorActionPreference=''Stop'';$ProgressPreference=''SilentlyContinue'';'
        $code += 'if((Get-FileHash -LiteralPath ' + (Quote-HostValue $remoteScript) + ' -Algorithm SHA256).Hash -ne ' + (Quote-HostValue $hash) + '){throw ''Host runner hash mismatch''};'
        $code += '& ' + (Quote-HostValue $remoteScript) +
            ' -Repository ' + (Quote-HostValue $controller.WorkerRepository) +
            ' -StateRoot ' + (Quote-HostValue $controller.WorkerStateRoot) +
            ' -RunId ' + (Quote-HostValue $runId) +
            ' -ExpectedCommit ' + (Quote-HostValue $plan.testedCommit) +
            ' -NodeDirectory ' + (Quote-HostValue $controller.WorkerNodeDirectory) +
            ' -ElectronBinary ' + (Quote-HostValue $settings.host.ElectronBinary) + ' -PrepareOnly'
        $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code))
        try {
            # Reuse the already pinned worker checkout under the host runner's
            # worker lock; this executes no Native and sends no second bundle.
            & ssh -o BatchMode=yes -o ConnectTimeout=8 -o ServerAliveInterval=20 -o ServerAliveCountMax=4 $controller.WorkerHost powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand $encoded
            if ($LASTEXITCODE -ne 0) { throw 'Host build transport failed; reconcile the remote host-result before retrying' }
        } finally {
            $remoteRun = $controller.WorkerHost + ':' + $controller.WorkerStateRoot.TrimEnd('/') + '/runs/' + $runId
            & scp -q -o BatchMode=yes -o ConnectTimeout=8 ($remoteRun + '/host-result.json') ($run + '/')
            if ($LASTEXITCODE -ne 0) { throw 'Host preparation receipt transfer failed' }
            & scp -q -o BatchMode=yes -o ConnectTimeout=8 ($remoteRun + '/*.log') ($run + '/')
            if ($LASTEXITCODE -ne 0) { throw 'Host preparation logs transfer failed' }
        }
    } else {
        & (Join-Path $PSScriptRoot 'windows-group-control.ps1') @arguments
    }
} catch {
    $failed = $true
    [IO.File]::WriteAllText((Join-Path $run 'stage-runner-error.txt'), $_.Exception.Message, [Text.UTF8Encoding]::new($false))
} finally {
    # The owned Run holds SSH in the foreground until it settles. Notify only
    # after it returns, without watching/re-reading mutable state during writes.
    & $settings.node (Join-Path $PSScriptRoot 'windows-group-notify.mjs') $settings.eventConfig $PlanFile $run $Stage
    if ($LASTEXITCODE -ne 0) { $failed = $true }
}
if ($failed) { exit 1 }
