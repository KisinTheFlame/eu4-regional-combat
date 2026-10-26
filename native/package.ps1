param(
    [Parameter(Mandatory=$true)][string]$Destination,
    [Parameter(Mandatory=$true)][string]$BaselineExe
)
$ErrorActionPreference = 'Stop'
$source = $PSScriptRoot
$destinationPath = [IO.Path]::GetFullPath($Destination)
if (Test-Path -LiteralPath $destinationPath) { throw 'Choose a new package directory; existing files will not be overwritten.' }
$baselineHash = (Get-FileHash -LiteralPath $BaselineExe -Algorithm SHA256).Hash.ToLowerInvariant()
if ($baselineHash -ne '97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e') { throw 'Unsupported unrestricted baseline.' }
foreach ($name in @('regional-combat.exe','regional_combat_native.dll')) {
    if (-not (Test-Path -LiteralPath (Join-Path $source "target\release\$name") -PathType Leaf)) { throw "Build release first: $name missing" }
}
New-Item -ItemType Directory -Path $destinationPath | Out-Null
$runtimePath = Join-Path $destinationPath 'regional-combat'
New-Item -ItemType Directory -Path $runtimePath | Out-Null
Copy-Item -LiteralPath (Join-Path $source 'target\release\regional-combat.exe') -Destination (Join-Path $destinationPath 'eu4.exe')
New-Item -ItemType Directory -Path (Join-Path $runtimePath 'bin') | Out-Null
Copy-Item -LiteralPath $BaselineExe -Destination (Join-Path $runtimePath 'bin\eu4.exe')
Copy-Item -LiteralPath (Join-Path $source 'target\release\regional_combat_native.dll') -Destination (Join-Path $runtimePath 'regional_combat_native.dll')
foreach ($dir in @('interface','localisation')) { New-Item -ItemType Directory -Path (Join-Path $destinationPath $dir) | Out-Null }
foreach ($relative in @('interface\unitpanel_main.gui','interface\regional_combat.gfx','localisation\rc_l_english.yml')) {
    Copy-Item -LiteralPath (Join-Path $source "resources\$relative") -Destination (Join-Path $destinationPath $relative)
}
Copy-Item -LiteralPath (Join-Path $source 'player-readme.txt') -Destination (Join-Path $destinationPath '区域战斗-安装说明.txt')
$notices = [Collections.Generic.List[string]]::new()
$notices.Add("Third-party notices for the regional-combat enhancement`r`n")
$notices.Add("===== MinHook (including embedded disassembler notices) =====`r`n" + (Get-Content -LiteralPath (Join-Path $source 'vendor\minhook\LICENSE.txt') -Raw))
$cargoHomePath = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
$registryRoots = @(Get-ChildItem -LiteralPath (Join-Path $cargoHomePath 'registry\src') -Directory)
$tree = & cargo tree --manifest-path (Join-Path $source 'Cargo.toml') --locked --offline --target x86_64-pc-windows-msvc --prefix none --format '{p}'
if ($LASTEXITCODE -ne 0) { throw 'Unable to resolve locked Windows dependencies.' }
$packages = @($tree | ForEach-Object { if ($_ -match '^([A-Za-z0-9_-]+) v([0-9.]+)(?: |$)' -and $Matches[1] -ne 'regional-combat-native') { $Matches[1] + '-' + $Matches[2] } } | Sort-Object -Unique)
if ($packages.Count -eq 0) { throw 'Empty dependency license inventory.' }
foreach ($identity in $packages) {
    $crate = @($registryRoots | ForEach-Object { Join-Path $_.FullName $identity } | Where-Object { Test-Path -LiteralPath $_ -PathType Container })
    if ($crate.Count -eq 0) { throw "Missing cached license source for $identity" }
    $licenseFiles = @(Get-ChildItem -LiteralPath $crate[0] -File | Where-Object { $_.Name -match '^(LICENSE|COPYING|NOTICE)' })
    if ($licenseFiles.Count -eq 0) { throw "Review dependency license manually: $identity" }
    foreach ($licenseFile in $licenseFiles) {
        $notices.Add("===== $identity / $($licenseFile.Name) =====`r`n" + (Get-Content -LiteralPath $licenseFile.FullName -Raw))
    }
}
$notices -join "`r`n`r`n" | Set-Content -LiteralPath (Join-Path $runtimePath 'THIRD_PARTY_NOTICES.txt') -Encoding utf8
$manifest = foreach ($file in Get-ChildItem -LiteralPath $destinationPath -Recurse -File) {
    [ordered]@{path=[IO.Path]::GetRelativePath($destinationPath,$file.FullName);bytes=$file.Length;sha256=(Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()}
}
# Keep publisher verification data outside the player directory / archive.
$manifest | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath ($destinationPath + '.manifest.json') -Encoding utf8NoBOM
Write-Output $destinationPath
