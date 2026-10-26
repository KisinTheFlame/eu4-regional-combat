$ErrorActionPreference = 'Stop'
$sourceRoot = Split-Path -Parent $PSScriptRoot
$buildRoot = Join-Path $sourceRoot 'build\entry'
New-Item -ItemType Directory -Force -Path $buildRoot | Out-Null
if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    $vsRoot = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (-not $vsRoot) { throw 'MSVC x64 compiler not found.' }
    $vcvars = Join-Path $vsRoot 'VC\Auxiliary\Build\vcvars64.bat'
    $setup = '"' + $vcvars + '" >nul && set'
    $environmentLines = & $env:ComSpec /d /s /c $setup
    if ($LASTEXITCODE -ne 0) { throw 'MSVC initialization failed.' }
    foreach ($line in $environmentLines) {
        if ($line -match '^([^=]+)=(.*)$') { [Environment]::SetEnvironmentVariable($matches[1], $matches[2], 'Process') }
    }
}
& cl.exe /nologo /std:c++20 /EHsc /W4 /WX /O2 /MT /utf-8 (Join-Path $PSScriptRoot 'enhanced_entry.cpp') ('/Fo' + (Join-Path $buildRoot 'entry.obj')) ('/Fe' + (Join-Path $buildRoot 'eu4.exe')) /link /SUBSYSTEM:WINDOWS user32.lib
if ($LASTEXITCODE -ne 0) { throw 'Entry executable build failed.' }
