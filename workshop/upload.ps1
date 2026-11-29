<#
.SYNOPSIS
    Packages and uploads Regional Combat to the Steam Workshop (beta or public channel).
.DESCRIPTION
    Reads workshop/item.toml, builds media covers via workshop/media/build.py,
    validates and packages mod/ via eu4-harmony, stamps channel-specific descriptor.mod
    metadata into target/workshop/<channel>/, and writes a SteamCMD VDF that never
    overwrites localized Workshop titles, descriptions, or visibility on updates.
.EXAMPLE
    .\workshop\upload.ps1 -Channel beta -DryRun
    .\workshop\upload.ps1 -Channel beta -User <steam-login> -Note "Update beta build"
    .\workshop\upload.ps1 -Channel public -User <steam-login> -Create
#>
[CmdletBinding()]
param(
    [ValidateSet("public", "beta")]
    [string]$Channel = "public",
    [string]$User = "",
    [switch]$Create,
    [string]$Note = "",
    [switch]$DryRun,
    [switch]$NoBuildMedia,
    [string]$HarmonyCli = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ItemTomlPath = Join-Path $RepoRoot "workshop\item.toml"
$ModDir = Join-Path $RepoRoot "mod"
$StageRoot = Join-Path $RepoRoot "target\workshop"
$StageDir = Join-Path $StageRoot $Channel
$VdfPath = Join-Path $StageRoot "$Channel.vdf"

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
    Set-Content -Path $Path -Value (($out -join "`n").TrimEnd("`n") + "`n") -NoNewline -Encoding UTF8
}

function Escape-Vdf([string]$Value) {
    # SteamCMD preserves raw newlines inside quoted VDF strings and renders `\n` literally.
    return $Value.Replace("`r`n", "`n").Replace("\", "\\").Replace('"', '\"').Replace("`t", "\t")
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

function Find-SteamCmd {
    if ($env:STEAMCMD) {
        if (-not (Test-Path $env:STEAMCMD)) { throw "STEAMCMD not found: $env:STEAMCMD" }
        return (Resolve-Path $env:STEAMCMD).Path
    }
    $cmd = Get-Command "steamcmd" -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $local = Join-Path $env:LOCALAPPDATA "eu4-harmony-dev\steamcmd\steamcmd.exe"
    if (Test-Path $local) { return $local }
    throw "steamcmd.exe not found on PATH, STEAMCMD, or $local"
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
Set-Content -Path $descPath -Value $descText -NoNewline -Encoding UTF8
Copy-Item -Path $coverPath -Destination (Join-Path $StageDir "thumbnail.png") -Force

$changeNote = if ($Note.Trim()) {
    $Note.Trim()
} elseif ($Create) {
    "Initial release."
} else {
    $short = (git -C $RepoRoot rev-parse --short HEAD 2>$null)
    if ($short) { "Update ($Channel, $short)" } else { "Update ($Channel)" }
}

$vdfLines = @(
    '"workshopitem"'
    '{'
    "`t`"appid`"`t`t`"236850`""
    "`t`"publishedfileid`"`t`t`"$itemId`""
    "`t`"contentfolder`"`t`t`"$(Escape-Vdf $StageDir)`""
    "`t`"previewfile`"`t`t`"$(Escape-Vdf (Join-Path $StageDir 'thumbnail.png'))`""
)
if ($Create) {
    $vdfLines += "`t`"visibility`"`t`t`"2`""
    $vdfLines += "`t`"title`"`t`t`"$(Escape-Vdf $channelName)`""
}
$vdfLines += "`t`"changenote`"`t`t`"$(Escape-Vdf $changeNote)`""
$vdfLines += '}'
Set-Content -Path $VdfPath -Value (($vdfLines -join "`n") + "`n") -NoNewline -Encoding UTF8

Write-Host "Staged ($Channel): $StageDir"
Write-Host "VDF: $VdfPath"
if ($DryRun) {
    Write-Host "`n--- Generated VDF (DryRun) ---"
    Get-Content $VdfPath
    Write-Host "`n--- Staged descriptor.mod ---"
    Get-Content $descPath
    exit 0
}

if (-not $User.Trim()) { throw "-User <steam-login> is required unless -DryRun is specified." }
$steamcmd = Find-SteamCmd
& $steamcmd +login $User +workshop_build_item $VdfPath +quit
if ($LASTEXITCODE -ne 0) { throw "SteamCMD exited with code $LASTEXITCODE" }

if ($Create) {
    $written = Get-Content $VdfPath -Raw
    if ($written -match '"publishedfileid"\s+"(\d+)"' -and [int64]$Matches[1] -ne 0) {
        $newId = [int64]$Matches[1]
        Set-TomlInt $ItemTomlPath $idKey $newId
        Write-Host "Created $Channel Workshop item $newId (private) and recorded $idKey = $newId in workshop/item.toml."
        Write-Host "URL: https://steamcommunity.com/sharedfiles/filedetails/?id=$newId"
    } else {
        throw "SteamCMD did not write a new publishedfileid into $VdfPath"
    }
} else {
    Write-Host "Uploaded Regional Combat ($Channel) to https://steamcommunity.com/sharedfiles/filedetails/?id=$itemId"
}
