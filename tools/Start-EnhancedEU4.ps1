[CmdletBinding()]
param([string]$RuntimeRoot, [switch]$WaitForGame)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
# A native entry launched from PowerShell 7 can inherit its incompatible module
# search path. Prefer this host's own modules without changing global settings.
$env:PSModulePath = (Join-Path $PSHOME 'Modules') + [IO.Path]::PathSeparator + $env:PSModulePath
if (-not $RuntimeRoot) { $RuntimeRoot = Split-Path -Parent $PSScriptRoot }
$RuntimeRoot = [IO.Path]::GetFullPath($RuntimeRoot).TrimEnd('\')
try {
    $manifest = Get-Content -LiteralPath (Join-Path $RuntimeRoot 'manifest.json') -Raw | ConvertFrom-Json
    $status = Get-Content -LiteralPath (Join-Path $RuntimeRoot 'deployment-status.json') -Raw | ConvertFrom-Json
    if ($status.state -ne 'complete' -or $manifest.schema -ne 1 -or $manifest.singlePlayerOnly -ne $true -or $manifest.runtimeRoot -ine $RuntimeRoot) { throw 'Installation is incomplete or manifest location is invalid.' }
    $exe = Join-Path $RuntimeRoot 'game\eu4.exe'
    if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant() -ne $manifest.approvedExeSha256) { throw 'Enhanced EXE identity changed; deployment must be revalidated.' }
    $expectedEntryHash = $manifest.originalSha256
    if ($manifest.PSObject.Properties.Name -contains 'entryPointSha256') { $expectedEntryHash = $manifest.entryPointSha256 }
    if ((Get-FileHash -LiteralPath $manifest.originalExe -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expectedEntryHash) { throw 'EU4 entry executable was changed. Shared game resources require revalidation before launching this enhancement.' }
    foreach ($file in $manifest.files | Where-Object { $_.kind -in @('app', 'host', 'config') }) {
        $path = [IO.Path]::GetFullPath((Join-Path $RuntimeRoot $file.path))
        if (-not $path.StartsWith($RuntimeRoot + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Manifest file escaped installation.' }
        if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -ne $file.sha256) { throw "Runtime file changed: $($file.path)" }
    }
    $running = @(Get-CimInstance Win32_Process -Filter "Name='eu4.exe'" | Where-Object { $_.ExecutablePath -ieq $exe })
    if ($running.Count) { throw 'This enhanced game is already running. Close it before launching another instance.' }
    $logRoot = Join-Path $RuntimeRoot 'logs'
    $runId = [DateTime]::Now.ToString('yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
    $log = Join-Path $logRoot ($runId + '.jsonl')
    $stdout = Join-Path $logRoot ($runId + '.stdout.log')
    $stderr = Join-Path $logRoot ($runId + '.stderr.log')
    $pythonw = Join-Path $RuntimeRoot 'python\Scripts\pythonw.exe'
    $script = Join-Path $RuntimeRoot 'app\combat_host.py'
    $dll = Join-Path $RuntimeRoot 'app\core_bridge.dll'
    # Every path is a Windows argument enclosed in quotes; reject characters
    # which could break this fixed argument construction (no shell is invoked).
    foreach ($value in @($script, $exe, $dll, $log, $manifest.userDirectory)) {
        if ($value.Contains('"') -or $value.Contains("`n") -or $value.Contains("`r")) { throw 'Invalid character in runtime path.' }
    }
    $arguments = '-s -B "' + $script + '" --launch --single-player --userdir "' + $manifest.userDirectory + '" --exe "' + $exe + '" --dll "' + $dll + '" --output "' + $log + '"'
    $process = Start-Process -FilePath $pythonw -ArgumentList $arguments -WorkingDirectory (Join-Path $RuntimeRoot 'app') -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
    [ordered]@{ hostPid = $process.Id; startedUtc = [DateTime]::UtcNow.ToString('o'); log = $log; stderr = $stderr } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $logRoot 'latest-launch.json') -Encoding UTF8
    $startupDeadline = [DateTime]::UtcNow.AddSeconds(45)
    $ready = $false
    do {
        Start-Sleep -Milliseconds 500
        $process.Refresh()
        if ($process.HasExited) { throw "Enhancement host exited before startup completed. Details: $stderr" }
        if (Test-Path -LiteralPath $log) {
            foreach ($line in Get-Content -LiteralPath $log -Tail 12) {
                try { $entry = $line | ConvertFrom-Json } catch { continue }
                if ($entry.event -eq 'ready') { $ready = $true; break }
            }
        }
    } until ($ready -or [DateTime]::UtcNow -ge $startupDeadline)
    if (-not $ready) { throw "Enhancement startup has not been confirmed. Do not load a game yet. Details: $stderr" }
    if ($WaitForGame) {
        $process.WaitForExit()
    }
} catch {
    # The shortcut is hidden, so report startup failures in an ordinary dialog.
    $failureMessage = $_.Exception.Message
    try { [IO.File]::WriteAllText((Join-Path $RuntimeRoot 'logs\startup-error.txt'), ($_ | Out-String), [Text.UTF8Encoding]::new($false)) } catch { }
    Add-Type -AssemblyName System.Windows.Forms
    [Windows.Forms.MessageBox]::Show($failureMessage, 'EU4 enhancement startup', 'OK', 'Error') | Out-Null
    throw
}
