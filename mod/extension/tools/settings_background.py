"""Generates mod/gfx/interface/rc_settings_background.dds.

The radius editor's background is the game's dark framed dialog texture
(tiles_dialog.dds, the one vanilla's "opaque_blue" dialogs use) stretched to
330x150 the way the game stretches a cornered tile: 32-pixel corners kept,
edges and center tiled. It is baked into a plain image because the editor
uses a non-interactive iconType, and icons draw sprites at their own size.

usage: python settings_background.py <EU4 install dir> <output .dds>
"""
import struct
import sys
from pathlib import Path

WIDTH, HEIGHT, BORDER = 330, 150, 32


def read_dds(path: Path) -> tuple[int, int, bytes]:
    data = path.read_bytes()
    height, width = struct.unpack_from("<II", data, 12)
    bits, = struct.unpack_from("<I", data, 88)
    if data[:4] != b"DDS " or bits != 32 or data[84:88] != b"\0\0\0\0":
        raise SystemExit(f"{path}: expected an uncompressed 32-bit DDS")
    return width, height, data[128:128 + width * height * 4]


def source_coordinate(v: int, size: int, source: int) -> int:
    if v < BORDER:
        return v
    if v >= size - BORDER:
        return source - (size - v)
    return BORDER + (v - BORDER) % (source - 2 * BORDER)


def main(game: Path, out: Path) -> None:
    sw, sh, pixels = read_dds(game / "gfx" / "interface" / "tiles_dialog.dds")
    body = bytearray()
    for y in range(HEIGHT):
        sy = source_coordinate(y, HEIGHT, sh)
        for x in range(WIDTH):
            i = (sy * sw + source_coordinate(x, WIDTH, sw)) * 4
            body += pixels[i:i + 4]
    header = bytearray(128)
    header[0:4] = b"DDS "
    # size, flags (caps|height|width|pitch|pixelformat), height, width, pitch
    struct.pack_into("<IIIII", header, 4, 124, 0x100F, HEIGHT, WIDTH, WIDTH * 4)
    # pixel format: size, RGB|alpha, no fourcc, 32 bits, R, G, B, A masks
    struct.pack_into("<II4sIIIII", header, 76, 32, 0x41, b"\0\0\0\0", 32, 0xFF0000, 0xFF00, 0xFF, 0xFF000000)
    struct.pack_into("<I", header, 108, 0x1000)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(bytes(header) + bytes(body))
    print(f"wrote {out} ({WIDTH}x{HEIGHT})")


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
