param([switch]$SkipTests)
$ErrorActionPreference = 'Stop'
$sourceRoot = $PSScriptRoot
$buildRoot = Join-Path $sourceRoot 'build'
New-Item -ItemType Directory -Force -Path $buildRoot | Out-Null
if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (-not (Test-Path -LiteralPath $vswhere)) { throw 'MSVC Build Tools are required.' }
    $vsRoot = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (-not $vsRoot) { throw 'MSVC x64 compiler component was not found.' }
    $vcvars = Join-Path $vsRoot 'VC\Auxiliary\Build\vcvars64.bat'
    $setup = '"' + $vcvars + '" >nul && set'
    $environmentLines = & $env:ComSpec /d /s /c $setup
    if ($LASTEXITCODE -ne 0) { throw 'MSVC environment initialization failed.' }
    foreach ($line in $environmentLines) {
        if ($line -match '^([^=]+)=(.*)$') {
            [Environment]::SetEnvironmentVariable($matches[1], $matches[2], 'Process')
        }
    }
}
$compiler = (Get-Command cl.exe -ErrorAction Stop).Source
function Build-Test([string]$Name, [string[]]$Sources, [string[]]$Libraries) {
    $targetRoot = Join-Path $buildRoot $Name
    New-Item -ItemType Directory -Force -Path $targetRoot | Out-Null
    $exe = Join-Path $targetRoot ($Name + '.exe')
    $argsList = @('/nologo', '/std:c++20', '/EHsc', '/W4', '/WX', '/utf-8', '/Od', '/Zi', '/FS', ('/I' + (Join-Path $sourceRoot 'src')), ('/Fo' + $targetRoot + '\'), ('/Fd' + (Join-Path $targetRoot 'compile.pdb')), ('/Fe' + $exe))
    $argsList += $Sources | ForEach-Object { Join-Path $sourceRoot $_ }
    $argsList += '/link'
    $argsList += $Libraries
    & $compiler @argsList
    if ($LASTEXITCODE -ne 0) { throw "Compilation failed: $Name" }
    if (-not $SkipTests) {
        & $exe
        if ($LASTEXITCODE -ne 0) { throw "Test failed: $Name" }
    }
}
Build-Test 'combat_core_test' @('src\combat_core.cpp', 'tests\combat_core_test.cpp') @()
Build-Test 'state_store_test' @('src\state_store.cpp', 'tests\state_store_test.cpp') @('bcrypt.lib', 'shell32.lib', 'ole32.lib')
Build-Test 'combat_session_test' @('src\combat_core.cpp', 'src\state_store.cpp', 'src\combat_session.cpp', 'tests\combat_session_test.cpp') @('bcrypt.lib', 'shell32.lib', 'ole32.lib')
$bridgeRoot = Join-Path $buildRoot 'core_bridge_test'
New-Item -ItemType Directory -Force -Path $bridgeRoot | Out-Null
$bridgeDll = Join-Path $bridgeRoot 'core_bridge.dll'
& $compiler /nologo /std:c++20 /EHsc /W4 /WX /utf-8 /LD /DRC_BRIDGE_BUILD /Od /Zi /FS ('/Fo' + $bridgeRoot + '\') ('/Fd' + (Join-Path $bridgeRoot 'compile.pdb')) ('/Fe' + $bridgeDll) (Join-Path $sourceRoot 'src\combat_core.cpp') (Join-Path $sourceRoot 'src\core_bridge.cpp') /link ('/IMPLIB:' + (Join-Path $bridgeRoot 'core_bridge.lib'))
if ($LASTEXITCODE -ne 0) { throw 'Compilation failed: core_bridge.dll' }
Build-Test 'core_bridge_test' @('tests\core_bridge_test.cpp') @()
