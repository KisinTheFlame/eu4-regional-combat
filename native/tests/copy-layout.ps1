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
    # Harmless byte fixtures for existing third-party configuration formats.
    # These are not functional plugin settings and never enter the player ZIP.
    $configFixtures = @{
        'cream_api.ini' = [byte[]](0x3B, 0x20, 0x74, 0x65, 0x73, 0x74, 0x0D, 0x0A)
        'another-plugin.INI' = [byte[]](0xEF, 0xBB, 0xBF, 0x3B, 0x20, 0xE4, 0xB8, 0xAD)
        'renderer.CfG' = [byte[]](0xFF, 0xFE, 0x3B, 0, 0x0D, 0, 0x0A, 0)
    }
    foreach ($name in $configFixtures.Keys) {
        [IO.File]::WriteAllBytes((Join-Path $fullRoot $name), $configFixtures[$name])
    }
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
    function Assert-PluginConfigs {
        foreach ($name in $configFixtures.Keys) {
            $source = Join-Path $fullRoot $name
            $target = Join-Path $fullRoot ('regional-combat\bin\' + $name)
            if (-not (Test-Path -LiteralPath $target -PathType Leaf)) {
                throw "Existing plugin configuration missing beside child game: $name"
            }
            $expected = [Convert]::ToBase64String($configFixtures[$name])
            if ([Convert]::ToBase64String([IO.File]::ReadAllBytes($source)) -ne $expected -or
                [Convert]::ToBase64String([IO.File]::ReadAllBytes($target)) -ne $expected) {
                throw "Existing plugin configuration changed or out of date: $name"
            }
        }
    }
    Assert-PluginConfigs
    Write-Output 'plugin-configs PASS: INI/CFG contents preserved byte-for-byte beside child game.'
    # An existing user's subsequent configuration edits must reach the next launch.
    $configFixtures['cream_api.ini'] = [Text.Encoding]::UTF8.GetBytes('; updated test fixture')
    [IO.File]::WriteAllBytes((Join-Path $fullRoot 'cream_api.ini'), $configFixtures['cream_api.ini'])
    $process = Start-Process -FilePath (Join-Path $fullRoot 'eu4.exe') -ArgumentList '--check' -WindowStyle Hidden -Wait -PassThru -RedirectStandardError $stderr -RedirectStandardOutput $stdout
    if ($process.ExitCode -ne 0) { throw (Get-Content -LiteralPath $stderr -Raw) }
    Assert-PluginConfigs
    Write-Output 'plugin-config-refresh PASS: root configuration edits synchronized on next launch.'
}
