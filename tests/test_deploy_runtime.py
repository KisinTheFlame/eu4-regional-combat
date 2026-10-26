import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


INSTALLER = Path(__file__).resolve().parents[1] / 'tools' / 'deploy_runtime.ps1'


@unittest.skipUnless(os.name == 'nt' and shutil.which('powershell.exe'), 'Windows PowerShell required')
class UserDirectorySerializationTests(unittest.TestCase):
    def test_native_userdir_is_exact_utf8_path_without_bom_or_line_ending(self):
        # Extract only the real serializer from the parsed installer. Never run
        # installer preflight or writes against the user's installed game.
        harness = r'''
$ErrorActionPreference = 'Stop'
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($args[0], [ref]$null, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
$definition = $ast.Find({ param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Write-Eu4UserDirectory'
}, $true)
if (-not $definition) { throw 'Native user-directory serializer missing' }
Invoke-Expression $definition.Extent.Text
Write-Eu4UserDirectory $args[1] $args[2]
'''
        with tempfile.TemporaryDirectory() as directory:
            script = Path(directory) / 'serialize.ps1'
            output = Path(directory) / 'userdir.txt'
            script.write_text(harness, encoding='utf-8-sig')
            for path in [r'C:\Users\kisin\Documents\Paradox Interactive\Europa Universalis IV',
                         'E:\\游戏目录\\Europa Universalis IV']:
                with self.subTest(path=path):
                    subprocess.run(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass',
                                    '-File', str(script), str(INSTALLER), str(output), path],
                                   check=True, capture_output=True, text=True)
                    self.assertEqual(output.read_bytes(), path.replace('\\', '/').encode('utf-8'))


if __name__ == '__main__':
    unittest.main()
