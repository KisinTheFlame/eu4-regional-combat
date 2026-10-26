"""Generates mod/gfx/interface/rc_settings_background.dds.

The radius editor's background is the army panel's own settings-popup
texture (exploration_navy_bg.dds, 348x310) shortened to 348x160: the top
150 rows keep the red title banner, the last 10 rows keep the bottom edge.
It is a plain image so the editor can use a non-interactive iconType.

usage: python settings_background.py <EU4 install dir> <output .dds>
"""
import struct
import sys
from pathlib import Path

TOP, BOTTOM = 150, 10


def main(game: Path, out: Path) -> None:
    data = (game / "gfx" / "interface" / "exploration_navy_bg.dds").read_bytes()
    height, width = struct.unpack_from("<II", data, 12)
    bits, = struct.unpack_from("<I", data, 88)
    if data[:4] != b"DDS " or bits != 32 or data[84:88] != b"\0\0\0\0":
        raise SystemExit("expected an uncompressed 32-bit DDS")
    pixels = data[128:128 + width * height * 4]
    row = width * 4
    rows = list(range(TOP)) + list(range(height - BOTTOM, height))
    body = b"".join(pixels[y * row:(y + 1) * row] for y in rows)
    header = bytearray(128)
    header[0:4] = b"DDS "
    # size, flags (caps|height|width|pitch|pixelformat), height, width, pitch
    struct.pack_into("<IIIII", header, 4, 124, 0x100F, len(rows), width, row)
    # pixel format: size, RGB|alpha, no fourcc, 32 bits, R, G, B, A masks
    struct.pack_into("<II4sIIIII", header, 76, 32, 0x41, b"\0\0\0\0", 32, 0xFF0000, 0xFF00, 0xFF, 0xFF000000)
    struct.pack_into("<I", header, 108, 0x1000)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(bytes(header) + body)
    print(f"wrote {out} ({width}x{len(rows)})")


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
