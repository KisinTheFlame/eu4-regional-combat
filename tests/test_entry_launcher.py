import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


@unittest.skipUnless(os.name == 'nt' and shutil.which('powershell.exe'), 'Windows PowerShell required')
class EntryLauncherTests(unittest.TestCase):
    def test_windows_powershell_resolves_default_and_explicit_runtime_root(self):
        source = (Path(__file__).resolve().parents[1] / 'tools' / 'Start-EnhancedEU4.ps1').read_text(encoding='utf-8')
        # Exercise the real parameter/default initialization under Windows 5.1;
        # stop before installation reads or game launch. In this host version,
        # PSScriptRoot is empty while parameter defaults are being evaluated.
        prefix, separator, _ = source.partition('\ntry {')
        self.assertTrue(separator)
        with tempfile.TemporaryDirectory(prefix='EU4 launcher ') as temporary:
            root = Path(temporary)
            app = root / 'app'
            app.mkdir()
            script = app / 'preflight.ps1'
            script.write_text(prefix + '\n$null = Get-Command Get-FileHash -ErrorAction Stop\n$null = Get-Command Get-CimInstance -ErrorAction Stop\nWrite-Output $RuntimeRoot\n', encoding='utf-8-sig')
            command = ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(script)]
            default = subprocess.run(command + ['-WaitForGame'], check=True, capture_output=True, text=True)
            self.assertEqual(Path(default.stdout.strip()), root)
            explicit = root / 'different runtime'
            result = subprocess.run(command + ['-RuntimeRoot', str(explicit)], check=True, capture_output=True, text=True)
            self.assertEqual(Path(result.stdout.strip()), explicit)
