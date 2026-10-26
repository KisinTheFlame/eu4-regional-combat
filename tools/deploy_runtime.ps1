[CmdletBinding()]
param(
    [switch]$Install,
    [string]$SourceRoot = (Split-Path -Parent $PSScriptRoot),
    [string]$StageRoot,
    [string]$ProbeEnvironment,
    [string]$GameRoot = 'E:\SteamLibrary\steamapps\common\Europa Universalis IV',
    [string]$RuntimeRoot,
    [string]$PythonExe,
    [string]$UserDirectory = (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Paradox Interactive\Europa Universalis IV'),
    [string]$ShortcutPath
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$approvedHash = '97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e'
function Full-Path([string]$Value) { return [IO.Path]::GetFullPath($Value).TrimEnd('\') }
function Write-Eu4UserDirectory([string]$Destination, [string]$Directory) {
    # The native parser discards its trimmed copy: BOM/newlines become part of
    # the path and can cause a pre-attach pops_api.dll startup crash.
    [IO.File]::WriteAllText($Destination, $Directory.Replace('\', '/'), [Text.UTF8Encoding]::new($false))
}
$SourceRoot = Full-Path $SourceRoot
$workspace = Split-Path -Parent (Split-Path -Parent $SourceRoot)
if (-not $StageRoot) { $StageRoot = Join-Path $workspace 'work\game-stage' }
if (-not $ProbeEnvironment) { $ProbeEnvironment = Join-Path $workspace 'work\native-probe-env' }
if (-not $RuntimeRoot) { $RuntimeRoot = Join-Path $GameRoot 'regional-combat-runtime' }
if (-not $PythonExe) { $PythonExe = (Get-Command python.exe -ErrorAction Stop).Source }
if (-not $ShortcutPath) { $ShortcutPath = Join-Path (Split-Path -Parent $SourceRoot) 'Start Enhanced EU4.lnk' }
$StageRoot = Full-Path $StageRoot
$ProbeEnvironment = Full-Path $ProbeEnvironment
$GameRoot = Full-Path $GameRoot
$RuntimeRoot = Full-Path $RuntimeRoot
$UserDirectory = Full-Path $UserDirectory
$PythonExe = Full-Path $PythonExe
$ShortcutPath = Full-Path $ShortcutPath
if ($RuntimeRoot -ine (Join-Path $GameRoot 'regional-combat-runtime')) { throw 'RuntimeRoot must be the dedicated regional-combat-runtime child of GameRoot.' }
if (Test-Path -LiteralPath $RuntimeRoot) { throw 'Runtime root already exists. This fresh-install script never overwrites or deletes an installation.' }
if (Test-Path -LiteralPath $ShortcutPath) { throw 'Shortcut already exists; choose a new ShortcutPath.' }
foreach ($directory in @($GameRoot, $StageRoot, $SourceRoot, $ProbeEnvironment, $UserDirectory, (Split-Path -Parent $ShortcutPath))) {
    $item = Get-Item -LiteralPath $directory
    if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Expected a real directory: $directory" }
}
$originalExe = Join-Path $GameRoot 'eu4.exe'
$originalHash = (Get-FileHash -LiteralPath $originalExe -Algorithm SHA256).Hash.ToLowerInvariant()
if ((Get-FileHash -LiteralPath (Join-Path $StageRoot 'eu4.exe') -Algorithm SHA256).Hash.ToLowerInvariant() -ne $approvedHash) { throw 'Staged executable is not the approved unrestricted baseline.' }
$pythonInfo = (& $PythonExe -c 'import sys,struct,json; print(json.dumps({"version":list(sys.version_info[:2]),"bits":struct.calcsize("P")*8}))') | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $pythonInfo.bits -ne 64 -or $pythonInfo.version[0] -ne 3 -or $pythonInfo.version[1] -ne 12) { throw 'The scoped Frida package requires the verified x64 Python 3.12 runtime.' }
$plan = [Collections.Generic.List[object]]::new()
$junctions = [Collections.Generic.List[object]]::new()
function Add-File([string]$From, [string]$Relative, [string]$Kind) {
    $item = Get-Item -LiteralPath $From
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Expected a real file: $From" }
    $destination = Full-Path (Join-Path $RuntimeRoot $Relative)
    if (-not $destination.StartsWith($RuntimeRoot + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'File destination escaped runtime root.' }
    $plan.Add([pscustomobject]@{ source = $item.FullName; path = $Relative; kind = $Kind; bytes = $item.Length; sha256 = (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash.ToLowerInvariant() })
}
function Add-Tree([string]$From, [string]$Relative, [string]$Kind) {
    $folder = Get-Item -LiteralPath $From
    if (-not $folder.PSIsContainer -or ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Refusing to traverse a junction: $From" }
    foreach ($item in Get-ChildItem -LiteralPath $From -Force) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Nested junction/symlink is not copied: $($item.FullName)" }
        if ($item.PSIsContainer) {
            if ($item.Name -notin @('__pycache__', 'save games', 'logs', 'crashes')) { Add-Tree $item.FullName (Join-Path $Relative $item.Name) $Kind }
        } elseif ($item.Extension -notin @('.log', '.tmp', '.dmp', '.pyc', '.eu4', '.bak')) {
            Add-File $item.FullName (Join-Path $Relative $item.Name) $Kind
        }
    }
}
# The staged real directories contain the reviewed GUI and native patch files.
# Junctions are inventoried and recreated; recursive copy never follows them.
foreach ($item in Get-ChildItem -LiteralPath $StageRoot -Force) {
    if ($item.PSIsContainer) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            if ($item.LinkType -ne 'Junction' -or @($item.Target).Count -ne 1) { throw "Unsupported stage link: $($item.FullName)" }
            $target = Full-Path ([string]@($item.Target)[0])
            if ($target -ine (Join-Path $GameRoot $item.Name)) { throw "Unexpected resource junction target: $target" }
            $targetItem = Get-Item -LiteralPath $target
            if (-not $targetItem.PSIsContainer -or ($targetItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Resource target is not a real directory: $target" }
            $junctions.Add([pscustomobject]@{ path = ('game\' + $item.Name); target = $target })
        } elseif ($item.Name -in @('interface', 'map', 'plugins')) {
            Add-Tree $item.FullName ('game\' + $item.Name) 'game'
        } else { throw "Unexpected real stage directory: $($item.FullName)" }
    } elseif (($item.Extension -in @('.dll', '.json', '.txt', '.md') -or $item.Name -eq 'eu4.exe') -and
              $item.Name -notin @('userdir.txt', 'console_history.txt', 'trigger_profile.txt')) {
        Add-File $item.FullName ('game\' + $item.Name) 'game'
    }
}
$appFiles = @('combat_host.py', 'core_client.py', 'inspect_baseline.py', 'probe_runtime.py', 'settings_preview.py', 'range_demo.py', 'runtime_state_store.py',
    'native_memory.js', 'native_geography.js', 'native_targets.js', 'native_routes_module.js', 'native_snapshot.js', 'native_orders.js',
    'native_settings_module.js', 'native_save_bridge.js', 'native_combat_runtime.js', 'native_range_preview.js', 'Start-EnhancedEU4.ps1')
foreach ($name in $appFiles) { Add-File (Join-Path $SourceRoot ('tools\' + $name)) ('app\' + $name) 'app' }
Add-File (Join-Path $SourceRoot 'build\core_bridge_test\core_bridge.dll') 'app\core_bridge.dll' 'app'
$sitePackages = Join-Path $ProbeEnvironment 'Lib\site-packages'
Add-Tree (Join-Path $sitePackages 'frida') 'python\Lib\site-packages\frida' 'host'
$metadata = @(Get-ChildItem -LiteralPath $sitePackages -Directory -Filter 'frida-*.dist-info')
if ($metadata.Count -ne 1) { throw 'Expected exactly one Frida distribution metadata directory.' }
Add-Tree $metadata[0].FullName ('python\Lib\site-packages\' + $metadata[0].Name) 'host'
if (-not ($plan | Where-Object { $_.path -eq 'python\Lib\site-packages\frida\_frida.pyd' })) { throw 'Native Frida extension missing.' }
if (@($plan.path | Group-Object | Where-Object Count -gt 1).Count) { throw 'Duplicate deployment destinations.' }
$inventory = [ordered]@{ mode = $(if ($Install) { 'install' } else { 'dry-run' }); runtimeRoot = $RuntimeRoot; originalExe = $originalExe;
    originalSha256 = $originalHash; approvedExeSha256 = $approvedHash; userDirectory = $UserDirectory; python = $PythonExe;
    files = $plan.ToArray(); junctions = $junctions.ToArray(); totalCopiedBytes = ($plan | Measure-Object bytes -Sum).Sum; shortcut = $ShortcutPath }
if (-not $Install) { $inventory | ConvertTo-Json -Depth 7; return }
# All preflight reads are complete. Every subsequent write is scoped to a new
# runtime directory, plus the explicitly chosen new shortcut. No deletion/move.
New-Item -ItemType Directory -Path $RuntimeRoot | Out-Null
$statusPath = Join-Path $RuntimeRoot 'deployment-status.json'
[ordered]@{ state = 'incomplete'; startedUtc = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json | Set-Content -LiteralPath $statusPath -Encoding UTF8
foreach ($folder in @('app', 'game', 'logs')) { New-Item -ItemType Directory -Path (Join-Path $RuntimeRoot $folder) | Out-Null }
& $PythonExe -m venv --without-pip (Join-Path $RuntimeRoot 'python')
if ($LASTEXITCODE -ne 0) { throw 'Scoped Python environment creation failed; incomplete directory retained.' }
foreach ($file in $plan) {
    $destination = Join-Path $RuntimeRoot $file.path
    $parentDirectory = Split-Path -Parent $destination
    if (-not (Test-Path -LiteralPath $parentDirectory)) { New-Item -ItemType Directory -Path $parentDirectory -Force | Out-Null }
    if (Test-Path -LiteralPath $destination) { throw "Unexpected existing destination: $destination" }
    Copy-Item -LiteralPath $file.source -Destination $destination
    if ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash.ToLowerInvariant() -ne $file.sha256) { throw "Post-copy hash mismatch: $destination" }
}
foreach ($link in $junctions) {
    $destination = Join-Path $RuntimeRoot $link.path
    New-Item -ItemType Junction -Path $destination -Target $link.target | Out-Null
    $created = Get-Item -LiteralPath $destination
    if ($created.LinkType -ne 'Junction' -or (Full-Path ([string]@($created.Target)[0])) -ine $link.target) { throw "Junction verification failed: $destination" }
}
$userdirPath = Join-Path $RuntimeRoot 'game\userdir.txt'
Write-Eu4UserDirectory $userdirPath $UserDirectory
$plan.Add([pscustomobject]@{ source = $null; path = 'game\userdir.txt'; kind = 'config'; bytes = (Get-Item -LiteralPath $userdirPath).Length; sha256 = (Get-FileHash -LiteralPath $userdirPath -Algorithm SHA256).Hash.ToLowerInvariant() })
$venvPython = Join-Path $RuntimeRoot 'python\Scripts\python.exe'
& $venvPython -s -B -c 'import frida,ctypes,sys; ctypes.WinDLL(sys.argv[1]); print("Frida",frida.__version__,"and core DLL loaded")' (Join-Path $RuntimeRoot 'app\core_bridge.dll')
if ($LASTEXITCODE -ne 0) { throw 'Scoped Frida/core DLL load verification failed.' }
if ((Get-FileHash -LiteralPath $originalExe -Algorithm SHA256).Hash.ToLowerInvariant() -ne $originalHash) { throw 'Original executable changed during deployment; launch is not enabled.' }
$manifest = [ordered]@{ schema = 1; deployedUtc = [DateTime]::UtcNow.ToString('o'); runtimeRoot = $RuntimeRoot; singlePlayerOnly = $true; tasksDefaultOff = $true;
    userDirectory = $UserDirectory; originalExe = $originalExe; originalSha256 = $originalHash; approvedExeSha256 = $approvedHash;
    basePython = $PythonExe; files = $plan.ToArray(); junctions = $junctions.ToArray() }
$manifest | ConvertTo-Json -Depth 7 | Set-Content -LiteralPath (Join-Path $RuntimeRoot 'manifest.json') -Encoding UTF8
$readme = @'
EU4 regional automatic combat enhancement

Launch with Start Enhanced EU4.lnk. This installation is for SINGLE PLAYER ONLY.
Army tasks default OFF. Use the new army button to enable a fixed-center task;
right-click it to edit radius and preview the geographic range. Actual movement
still follows the native game's legal route and fort rules.

The original game executable remains unchanged. The enhanced executable and
reviewed interface/plugin files live in game; other resources are junctions to
the original install. Do not run Steam verification/update while this game is
running. If the original EXE changes, the launcher blocks until revalidated.

The enhanced game uses the original Documents user directory, including existing
saves, settings and mod descriptors. Enhanced task sidecars are stored in its
regional-combat subdirectory; the native save format is not changed by this
sidecar mechanism. Copying a save alone does not transfer its tasks. Original-
program save-read compatibility of the third-party baseline remains subject to
separate testing. Do not edit game/userdir.txt with an editor that adds a BOM or
trailing newline: the game's native parser requires the exact path bytes.

The private Python environment contains Frida only, no pip or global installs.
It depends on the installed Python 3.12 runtime referenced in manifest.json.
Logs are in logs. A failed install remains marked incomplete; do not launch it.
To return to ordinary EU4, launch the original installation's eu4.exe normally.
Do not recursively delete resource junctions with tools that follow links.
'@
[IO.File]::WriteAllText((Join-Path $RuntimeRoot 'README.txt'), $readme, [Text.UTF8Encoding]::new($false))
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($ShortcutPath)
$shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$shortcut.Arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + (Join-Path $RuntimeRoot 'app\Start-EnhancedEU4.ps1') + '"'
$shortcut.WorkingDirectory = $RuntimeRoot
$shortcut.IconLocation = (Join-Path $RuntimeRoot 'game\eu4.exe') + ',0'
$shortcut.Description = 'EU4 regional automatic combat (single player)'
$shortcut.WindowStyle = 7
$shortcut.Save()
if (-not (Test-Path -LiteralPath $ShortcutPath -PathType Leaf)) { throw 'Shortcut creation was not verified.' }
[ordered]@{ state = 'complete'; completedUtc = [DateTime]::UtcNow.ToString('o'); shortcut = $ShortcutPath; verifiedCopiedFiles = $plan.Count } | ConvertTo-Json | Set-Content -LiteralPath $statusPath -Encoding UTF8
[pscustomobject]@{ deployed = $true; runtimeRoot = $RuntimeRoot; shortcut = $ShortcutPath; copiedFiles = $plan.Count; junctions = $junctions.Count; originalUnchanged = $true }
