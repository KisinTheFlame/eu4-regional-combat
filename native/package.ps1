param([Parameter(Mandatory=$true)][string]$Destination)
$ErrorActionPreference = 'Stop'
$source = $PSScriptRoot
$destinationPath = [IO.Path]::GetFullPath($Destination)
if (Test-Path -LiteralPath $destinationPath) { throw 'Choose a new package directory; existing files will not be overwritten.' }
foreach ($name in @('regional-combat.exe','regional_combat_native.dll')) {
    if (-not (Test-Path -LiteralPath (Join-Path $source "target\release\$name") -PathType Leaf)) { throw "Build release first: $name missing" }
}
New-Item -ItemType Directory -Path $destinationPath | Out-Null
foreach ($name in @('regional-combat.exe','regional_combat_native.dll')) {
    Copy-Item -LiteralPath (Join-Path $source "target\release\$name") -Destination (Join-Path $destinationPath $name)
}
Copy-Item -LiteralPath (Join-Path $source 'resources') -Destination (Join-Path $destinationPath 'resources') -Recurse
Copy-Item -LiteralPath (Join-Path $source 'README.md') -Destination (Join-Path $destinationPath 'README.md')
Copy-Item -LiteralPath (Join-Path $source 'Cargo.lock') -Destination (Join-Path $destinationPath 'Cargo.lock')
Copy-Item -LiteralPath (Join-Path $source 'regional-combat.example.json') -Destination (Join-Path $destinationPath 'regional-combat.example.json')
$licensePath = Join-Path $destinationPath 'licenses'
New-Item -ItemType Directory -Path $licensePath | Out-Null
Copy-Item -LiteralPath (Join-Path $source 'vendor\minhook\LICENSE.txt') -Destination (Join-Path $licensePath 'MinHook.txt')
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
    $crateLicensePath = Join-Path $licensePath $identity
    New-Item -ItemType Directory -Path $crateLicensePath | Out-Null
    foreach ($licenseFile in $licenseFiles) { Copy-Item -LiteralPath $licenseFile.FullName -Destination (Join-Path $crateLicensePath $licenseFile.Name) }
}
$manifest = foreach ($file in Get-ChildItem -LiteralPath $destinationPath -Recurse -File) {
    [ordered]@{path=[IO.Path]::GetRelativePath($destinationPath,$file.FullName);bytes=$file.Length;sha256=(Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()}
}
$manifest | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $destinationPath 'manifest.json') -Encoding utf8NoBOM
Write-Output $destinationPath
