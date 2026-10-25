"""Read-only prerequisite check for the one approved EU4 executable.

This tool does not patch, execute, attach to, or inject into the target. Passing
is a static file identity/layout check, not proof that any hook is safe.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import struct
import sys

APPROVED_SHA256 = "97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e"


class InvalidPE(ValueError):
    pass


def parse_pe(data: bytes) -> dict:
    def need(offset: int, size: int, description: str) -> None:
        if offset < 0 or size < 0 or offset + size > len(data):
            raise InvalidPE(f"Out of bounds: {description}")

    def unpack(fmt: str, offset: int):
        need(offset, struct.calcsize(fmt), fmt)
        return struct.unpack_from(fmt, data, offset)

    need(0, 64, "DOS header")
    if data[:2] != b"MZ":
        raise InvalidPE("Missing DOS signature")
    pe, = unpack("<I", 0x3C)
    need(pe, 24, "PE header")
    if data[pe:pe + 4] != b"PE\0\0":
        raise InvalidPE("Missing PE signature")
    machine, count = unpack("<HH", pe + 4)
    optional_size, characteristics = unpack("<HH", pe + 20)
    if machine != 0x8664:
        raise InvalidPE("Not AMD64")
    if not 1 <= count <= 96:
        raise InvalidPE("Invalid section count")
    if not characteristics & 2:
        raise InvalidPE("Image is not executable")
    optional = pe + 24
    need(optional, optional_size, "optional header")
    if optional_size < 144 or unpack("<H", optional)[0] != 0x20B:
        raise InvalidPE("Not a complete PE32+ optional header")
    entry, = unpack("<I", optional + 16)
    image_base, = unpack("<Q", optional + 24)
    section_alignment, file_alignment = unpack("<II", optional + 32)
    image_size, headers_size = unpack("<II", optional + 56)
    directory_count, = unpack("<I", optional + 108)
    if directory_count < 4 or 112 + directory_count * 8 > optional_size:
        raise InvalidPE("Invalid data directory count")
    if (not section_alignment or section_alignment & (section_alignment - 1)
            or not file_alignment or file_alignment & (file_alignment - 1)
            or section_alignment < file_alignment):
        raise InvalidPE("Invalid section/file alignment")
    table = optional + optional_size
    need(table, count * 40, "section table")
    if headers_size < table + count * 40 or headers_size > len(data):
        raise InvalidPE("Invalid header size")
    sections = []
    for index in range(count):
        fields = unpack("<8sIIIIIIHHI", table + 40 * index)
        name, virtual_size, rva, raw_size, raw_offset = fields[:5]
        name = name.rstrip(b"\0").decode("ascii", errors="replace")
        flags = fields[-1]
        extent = max(virtual_size, raw_size)
        if (not extent or rva < headers_size or rva % section_alignment
                or rva + extent > image_size):
            raise InvalidPE(f"Invalid virtual section range: {name}")
        if raw_size:
            if raw_offset < headers_size or raw_offset % file_alignment:
                raise InvalidPE(f"Invalid raw section alignment: {name}")
            need(raw_offset, raw_size, f"section {name}")
        for prior in sections:
            if rva < prior["rva"] + prior["mapped_size"] and prior["rva"] < rva + extent:
                raise InvalidPE("Overlapping virtual sections")
            if raw_size and prior["raw_size"] and (raw_offset < prior["raw_offset"] + prior["raw_size"]
                    and prior["raw_offset"] < raw_offset + raw_size):
                raise InvalidPE("Overlapping raw sections")
        sections.append(dict(name=name, rva=rva, virtual_size=virtual_size,
                             mapped_size=extent, raw_offset=raw_offset,
                             raw_size=raw_size, characteristics=flags))

    def mapped(rva: int, size: int = 1) -> tuple[int, dict]:
        if size <= 0 or rva < 0 or rva + size > 0x100000000:
            raise InvalidPE("Invalid RVA request")
        matches = [section for section in sections
                   if section["rva"] <= rva and rva + size <= section["rva"] + section["raw_size"]]
        if len(matches) != 1:
            raise InvalidPE(f"RVA is not uniquely file-backed: {rva:#x}+{size:#x}")
        section = matches[0]
        return section["raw_offset"] + rva - section["rva"], section

    _, entry_section = mapped(entry)
    if not entry_section["characteristics"] & 0x20000000:
        raise InvalidPE("Entry point is not executable")
    exception_rva, exception_size = unpack("<II", optional + 112 + 3 * 8)
    if not exception_rva or not exception_size or exception_size % 12:
        raise InvalidPE("Invalid x64 exception directory size")
    exception_offset, exception_section = mapped(exception_rva, exception_size)
    previous_begin = -1
    entries = exception_size // 12
    for index in range(entries):
        begin, end, unwind = unpack("<III", exception_offset + index * 12)
        if begin >= end or begin <= previous_begin:
            raise InvalidPE("Invalid or unsorted runtime function range")
        _, code_section = mapped(begin, end - begin)
        if not code_section["characteristics"] & 0x20000000:
            raise InvalidPE("Runtime function range is not executable")
        mapped(unwind & ~3, 4)
        previous_begin = begin
    pdata_sections = [section for section in sections if section["name"] == ".pdata"]
    if len(pdata_sections) != 1:
        raise InvalidPE("Expected one original .pdata section")
    pdata = pdata_sections[0]
    # The modified image relocates the active exception directory into .mnutst;
    # do not incorrectly assume its .pdata section is the active directory.
    mapped(pdata["rva"], pdata["raw_size"])
    return dict(machine="AMD64", format="PE32+", image_base=f"0x{image_base:x}",
                image_size=image_size, entry_rva=f"0x{entry:x}", section_count=count,
                sections=[dict(name=s["name"], rva=f"0x{s['rva']:x}",
                               virtual_size=s["virtual_size"], raw_offset=s["raw_offset"],
                               raw_size=s["raw_size"], characteristics=f"0x{s['characteristics']:08x}")
                          for s in sections],
                exception_directory=dict(rva=f"0x{exception_rva:x}", size=exception_size,
                                         section=exception_section["name"], runtime_functions=entries),
                pdata_rva=f"0x{pdata['rva']:x}")


def inspect(path: Path) -> dict:
    result = dict(path=str(path.resolve()), accepted=False, approved_sha256=APPROVED_SHA256)
    try:
        # Parse precisely the bytes that were hashed; never reread different bytes.
        data = path.read_bytes()
        actual = hashlib.sha256(data).hexdigest()
        result.update(sha256=actual, bytes=len(data), hash_matches=actual == APPROVED_SHA256)
        result["pe"] = parse_pe(data)
        result["accepted"] = result["hash_matches"]
        result["reason"] = "Approved file identity and PE layout" if result["accepted"] else "Unapproved SHA256"
    except (OSError, InvalidPE) as error:
        result["reason"] = str(error)
    return result


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("--output", type=Path, help="Optional JSON report; never the input executable")
    args = parser.parse_args(argv)
    if args.output:
        try:
            if args.output.resolve() == args.exe.resolve() or (args.output.exists() and args.output.samefile(args.exe)):
                parser.error("--output must not refer to the input executable")
        except OSError as error:
            parser.error(str(error))
    result = inspect(args.exe)
    report = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
    if args.output:
        try:
            args.output.write_text(report, encoding="utf-8")
        except OSError as error:
            print(f"Cannot write report: {error}", file=sys.stderr)
            return 2
    print(report, end="")
    return 0 if result["accepted"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
