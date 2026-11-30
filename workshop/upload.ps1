<#
.SYNOPSIS
    Packages and uploads Regional Combat to the Steam Workshop (beta or public channel).
.DESCRIPTION
    Reads workshop/item.toml and workshop/workshop.toml, builds media covers and
    showcase slides via workshop/media/build.py, validates and packages mod/ via
    eu4-harmony, stamps channel-specific descriptor.mod metadata into
    target/workshop/<channel>/, and uploads through the signed-in desktop Steam
    client via `eu4-harmony workshop` (no SteamCMD).
.EXAMPLE
    .\workshop\upload.ps1 -Channel beta -DryRun
    .\workshop\upload.ps1 -Channel beta -Note "Update beta build" -SyncPage
    .\workshop\upload.ps1 -Channel public -Create
#>
[CmdletBinding()]
param(
    [ValidateSet("public", "beta")]
    [string]$Channel = "public",
    [switch]$Create,
    [switch]$SyncPage,
    [ValidateSet("", "public", "friends", "private", "unlisted")]
    [string]$Visibility = "",
    [string]$Note = "",
    [switch]$DryRun,
    [switch]$NoBuildMedia,
    [string]$HarmonyCli = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ItemTomlPath = Join-Path $RepoRoot "workshop\item.toml"
$WorkshopTomlPath = Join-Path $RepoRoot "workshop\workshop.toml"
$ModDir = Join-Path $RepoRoot "mod"
$StageRoot = Join-Path $RepoRoot "target\workshop"
$StageDir = Join-Path $StageRoot $Channel

function Read-TomlInt([string]$Text, [string]$Key) {
    foreach ($line in ($Text -split "`r?`n")) {
        $clean = ($line -split "#", 2)[0].Trim()
        if ($clean -match "^$([regex]::Escape($Key))\s*=\s*(\d+)$") {
            return [int64]$Matches[1]
        }
    }
    return 0
}

function Set-TomlInt([string]$Path, [string]$Key, [int64]$Value) {
    $lines = (Get-Content $Path -Raw) -split "`r?`n"
    $updated = $false
    $out = foreach ($line in $lines) {
        $clean = ($line -split "#", 2)[0].Trim()
        if (-not $updated -and $clean -match "^$([regex]::Escape($Key))\s*=") {
            $updated = $true
            "$Key = $Value"
        } else {
            $line
        }
    }
    if (-not $updated) { $out += "$Key = $Value" }
    [System.IO.File]::WriteAllText($Path, (($out -join "`n").TrimEnd("`n") + "`n"), (New-Object System.Text.UTF8Encoding($false)))
}

function Read-ChannelId([string]$Text, [string]$ChannelName) {
    $inSection = $false
    $target = "[channels.$ChannelName]"
    foreach ($line in ($Text -split "`r?`n")) {
        $clean = ($line -split "#", 2)[0].Trim()
        if ($clean -match '^\[.*\]$') {
            $inSection = ($clean -eq $target)
            continue
        }
        if ($inSection -and $clean -match '^published_file_id\s*=\s*(\d+)$') {
            return [int64]$Matches[1]
        }
    }
    return 0
}

function Find-HarmonyCli([string]$Explicit) {
    if ($Explicit) {
        if (-not (Test-Path $Explicit)) { throw "HarmonyCli not found: $Explicit" }
        return (Resolve-Path $Explicit).Path
    }
    if ($env:EU4_HARMONY_CLI -and (Test-Path $env:EU4_HARMONY_CLI)) {
        return (Resolve-Path $env:EU4_HARMONY_CLI).Path
    }
    $cmd = Get-Command "eu4-harmony" -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    throw "eu4-harmony.exe not found on PATH; pass -HarmonyCli <path> or set EU4_HARMONY_CLI"
}

$itemText = Get-Content $ItemTomlPath -Raw
$idKey = if ($Channel -eq "beta") { "beta_published_file_id" } else { "published_file_id" }
$itemId = Read-TomlInt $itemText $idKey
$channelName = if ($Channel -eq "beta") { "Regional Combat (Beta)" } else { "Regional Combat" }

if ($Create -and $itemId -ne 0) {
    throw "Channel '$Channel' already has $idKey = $itemId in workshop/item.toml; upload without -Create."
}
if (-not $Create -and $itemId -eq 0) {
    throw "Channel '$Channel' has $idKey = 0 in workshop/item.toml; create it first with -Create."
}

if (-not $NoBuildMedia) {
    Write-Host "Building Workshop media..."
    python (Join-Path $RepoRoot "workshop\media\build.py")
    if ($LASTEXITCODE -ne 0) { throw "workshop/media/build.py failed" }
}

$coverPath = if ($Channel -eq "beta") {
    Join-Path $RepoRoot "target\workshop-media\thumbnail-beta.png"
} else {
    Join-Path $ModDir "thumbnail.png"
}
if (-not (Test-Path $coverPath)) { throw "Cover image not found: $coverPath" }
if ((Get-Item $coverPath).Length -ge 1048576) { throw "Cover image exceeds Steam's 1 MiB limit: $coverPath" }

$cli = Find-HarmonyCli $HarmonyCli
Write-Host "Checking mod with $cli..."
& $cli check $ModDir
if ($LASTEXITCODE -ne 0) { throw "eu4-harmony check failed" }

if (Test-Path $StageDir) { Remove-Item -Recurse -Force $StageDir }
New-Item -ItemType Directory -Force -Path $StageRoot | Out-Null
Write-Host "Packaging mod into $StageDir..."
& $cli package $ModDir --out $StageDir
if ($LASTEXITCODE -ne 0) { throw "eu4-harmony package failed" }

# Stamp channel-specific descriptor.mod metadata and preview cover.
$descPath = Join-Path $StageDir "descriptor.mod"
$descLines = (Get-Content $descPath -Raw) -split "`r?`n" | Where-Object { $_ -notmatch '^\s*remote_file_id\s*=' }
$descText = ($descLines -join "`n").TrimEnd("`n") + "`n"
$descText = [regex]::Replace($descText, 'name="[^"]*"', "name=`"$channelName`"", 1)
if ($itemId -ne 0) {
    $descText += "remote_file_id=`"$itemId`"`n"
}
[System.IO.File]::WriteAllText($descPath, $descText, (New-Object System.Text.UTF8Encoding($false)))
Copy-Item -Path $coverPath -Destination (Join-Path $StageDir "thumbnail.png") -Force

$changeNote = if ($Note.Trim()) {
    $Note.Trim()
} elseif ($Create) {
    "Initial release."
} else {
    $short = (git -C $RepoRoot rev-parse --short HEAD 2>$null)
    if ($short) { "Update ($Channel, $short)" } else { "Update ($Channel)" }
}

$uploadArgs = @("workshop", "upload", "--config", $WorkshopTomlPath, "--channel", $Channel, "--note", $changeNote)
if ($Create) { $uploadArgs += "--create" }
if ($SyncPage) { $uploadArgs += "--sync-page" }
if ($Visibility) { $uploadArgs += @("--visibility", $Visibility) }

Write-Host "Staged ($Channel): $StageDir"
if ($DryRun) {
    Write-Host "`n--- Command (DryRun) ---"
    Write-Host "$cli $($uploadArgs -join ' ')"
    Write-Host "`n--- Staged descriptor.mod ---"
    Get-Content $descPath
    exit 0
}

& $cli @uploadArgs
if ($LASTEXITCODE -ne 0) { throw "eu4-harmony workshop upload exited with code $LASTEXITCODE" }

if ($Create) {
    $newId = Read-ChannelId (Get-Content $WorkshopTomlPath -Raw) $Channel
    if ($newId -ne 0) {
        Set-TomlInt $ItemTomlPath $idKey $newId
        Write-Host "Recorded $idKey = $newId in workshop/item.toml."
    }
}
