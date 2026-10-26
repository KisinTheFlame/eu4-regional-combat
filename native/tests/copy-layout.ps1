param(
    [Parameter(Mandatory=$true)][string]$Launcher,
    [string]$BundleZip,
    [string]$GameRoot
)
$ErrorActionPreference = 'Stop'
# Run the shipped entry point without starting EU4. Retain evidence under target.
$probeRoot = Join-Path $PSScriptRoot ('..\target\copy-layout-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $probeRoot | Out-Null
Copy-Item -LiteralPath $Launcher -Destination (Join-Path $probeRoot 'eu4.exe')
function Check-Entry([string]$Name, [string]$Expected) {
    $stderr = Join-Path $probeRoot ($Name + '.stderr.txt')
    $process = Start-Process -FilePath (Join-Path $probeRoot 'eu4.exe') -ArgumentList '--check' -WindowStyle Hidden -Wait -PassThru -RedirectStandardError $stderr -RedirectStandardOutput (Join-Path $probeRoot ($Name + '.stdout.txt'))
    $result = Get-Content -LiteralPath $stderr -Raw | ConvertFrom-Json
    if ($process.ExitCode -ne 1 -or $result.ok -ne $false -or $result.error -notlike "*$Expected*") {
        throw "$Name failed: $($result.error)"
    }
    Write-Output "$Name PASS: $($result.error)"
}
Check-Entry 'entry-only' 'regional-combat/bin/eu4.exe'
# A partial new installation must not silently select an old configuration.
New-Item -ItemType Directory -Path (Join-Path $probeRoot 'regional-combat') | Out-Null
Set-Content -LiteralPath (Join-Path $probeRoot 'regional-combat.json') -Value '{}' -Encoding utf8NoBOM
Check-Entry 'partial-copy-with-old-config' 'regional-combat/bin/eu4.exe'
# The legacy layout remains supported only when it actually has a configuration.
Remove-Item -LiteralPath (Join-Path $probeRoot 'regional-combat')
Check-Entry 'legacy-config-selected' 'Invalid launcher config'
if ($BundleZip) {
    if (-not $GameRoot) { throw 'GameRoot is required for the full-copy check.' }
    $fullRoot = Join-Path $probeRoot 'full-copy'
    Expand-Archive -LiteralPath $BundleZip -DestinationPath $fullRoot
    Copy-Item -LiteralPath $Launcher -Destination (Join-Path $fullRoot 'eu4.exe') -Force
    foreach ($name in @('common', 'map')) {
        New-Item -ItemType Junction -Path (Join-Path $fullRoot $name) -Target (Join-Path $GameRoot $name) | Out-Null
    }
    $userRoot = [IO.Path]::GetFullPath((Join-Path $probeRoot 'isolated-user'))
    [IO.File]::WriteAllText((Join-Path $fullRoot 'userdir.txt'), $userRoot)
    if ((Test-Path -LiteralPath (Join-Path $fullRoot 'regional-combat.json')) -or (Test-Path -LiteralPath $userRoot)) {
        throw 'Full-copy fixture must start without configuration or user data.'
    }
    $stderr = Join-Path $probeRoot 'full-copy.stderr.txt'
    $stdout = Join-Path $probeRoot 'full-copy.stdout.txt'
    $process = Start-Process -FilePath (Join-Path $fullRoot 'eu4.exe') -ArgumentList '--check' -WindowStyle Hidden -Wait -PassThru -RedirectStandardError $stderr -RedirectStandardOutput $stdout
    if ($process.ExitCode -ne 0) { throw (Get-Content -LiteralPath $stderr -Raw) }
    $result = Get-Content -LiteralPath $stdout -Raw | ConvertFrom-Json
    $records = @(Get-ChildItem -LiteralPath (Join-Path $userRoot 'regional-combat\launcher-v3') -Recurse -Filter runtime.json)
    if (-not $result.ok -or -not $result.checked_only -or $records.Count -ne 1) {
        throw 'Full-copy startup did not generate its internal configuration.'
    }
    Write-Output 'full-copy PASS: no existing config; runtime.json generated automatically; game not launched.'
}
