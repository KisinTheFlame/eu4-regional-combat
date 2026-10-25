"""Synthetic PE fixtures test validation without distributing a game executable."""
import contextlib
import importlib.util
import io
from pathlib import Path
import struct
import tempfile
import unittest

TOOL = Path(__file__).resolve().parents[1] / "tools" / "inspect_baseline.py"
SPEC = importlib.util.spec_from_file_location("inspect_baseline", TOOL)
baseline = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(baseline)


def fixture() -> bytearray:
    data = bytearray(0x600)
    data[:2] = b"MZ"
    struct.pack_into("<I", data, 0x3C, 0x80)
    data[0x80:0x84] = b"PE\0\0"
    struct.pack_into("<HHIIIHH", data, 0x84, 0x8664, 2, 0, 0, 0, 240, 2)
    optional = 0x98
    struct.pack_into("<H", data, optional, 0x20B)
    struct.pack_into("<I", data, optional + 16, 0x1000)
    struct.pack_into("<Q", data, optional + 24, 0x140000000)
    struct.pack_into("<II", data, optional + 32, 0x1000, 0x200)
    struct.pack_into("<II", data, optional + 56, 0x3000, 0x200)
    struct.pack_into("<I", data, optional + 108, 16)
    struct.pack_into("<II", data, optional + 112 + 24, 0x2000, 12)
    table = optional + 240
    struct.pack_into("<8sIIIIIIHHI", data, table, b".text", 0x200, 0x1000, 0x200, 0x200, 0, 0, 0, 0, 0x60000020)
    struct.pack_into("<8sIIIIIIHHI", data, table + 40, b".pdata", 0x200, 0x2000, 0x200, 0x400, 0, 0, 0, 0, 0x40000040)
    struct.pack_into("<III", data, 0x400, 0x1000, 0x1010, 0x2020)
    data[0x420] = 1
    return data


class InspectBaselineTests(unittest.TestCase):
    def test_valid_layout_and_unknown_hash_rejected(self):
        result = baseline.parse_pe(fixture())
        self.assertEqual(result["exception_directory"]["runtime_functions"], 1)
        self.assertEqual(result["machine"], "AMD64")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "sample.exe"
            path.write_bytes(fixture())
            before = path.read_bytes()
            self.assertFalse(baseline.inspect(path)["accepted"])
            report = Path(tmp) / "report.json"
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(baseline.main([str(path), "--output", str(report)]), 1)
            self.assertIn('"accepted": false', report.read_text(encoding="utf-8"))
            self.assertEqual(before, path.read_bytes())

    def test_refuses_overwriting_input(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "sample.exe"
            path.write_bytes(fixture())
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                baseline.main([str(path), "--output", str(path)])
            self.assertEqual(path.read_bytes(), fixture())

    def test_invalid_headers_and_sections(self):
        variants = []
        variants.append(fixture()[:100])
        data = fixture(); data[:2] = b"XX"; variants.append(data)
        for fmt, offset, value in [("<H", 0x84, 0x14C), ("<H", 0x98, 0x10B),
                                   ("<H", 0x86, 97), ("<I", 0x98 + 108, 100),
                                   ("<I", 0x98 + 240 + 40 + 12, 0x1000),
                                   ("<I", 0x98 + 240 + 40 + 20, 0x800)]:
            data = fixture(); struct.pack_into(fmt, data, offset, value); variants.append(data)
        for index, data in enumerate(variants):
            with self.subTest(index=index), self.assertRaises(baseline.InvalidPE):
                baseline.parse_pe(data)

    def test_invalid_runtime_function_mappings(self):
        for begin, end, unwind in [(0x1000, 0x1000, 0x2020), (0x2000, 0x2010, 0x2020),
                                   (0x1000, 0x1400, 0x2020), (0x1000, 0x1010, 0x9000)]:
            data = fixture(); struct.pack_into("<III", data, 0x400, begin, end, unwind)
            with self.subTest(begin=begin, end=end, unwind=unwind), self.assertRaises(baseline.InvalidPE):
                baseline.parse_pe(data)

    def test_missing_file_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertFalse(baseline.inspect(Path(tmp) / "missing.exe")["accepted"])


if __name__ == "__main__":
    unittest.main()
