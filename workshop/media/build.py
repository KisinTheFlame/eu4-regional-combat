#!/usr/bin/env python3
"""Build Steam Workshop covers and 16:9 showcase slides for Regional Combat.

Outputs generated artifacts into `target/workshop-media/` so only clean source
assets and this script are tracked in Git.
"""

from __future__ import annotations

from pathlib import Path
import tomllib
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[2]
RAW = ROOT / "workshop" / "media" / "raw"
COVER_SRC = ROOT / "mod" / "thumbnail.png"
OUT = ROOT / "target" / "workshop-media"

# Palette unified with Harmony's flagship Workshop media.
BG_TOP = (13, 21, 32)
BG_BOT = (21, 33, 48)
CARD_BG = (25, 38, 54)
CARD_BG_ALT = (20, 31, 45)
CARD_BORDER = (52, 74, 98)
TEAL = (68, 190, 174)
TEAL_DARK = (24, 72, 68)
GOLD = (218, 179, 102)
GOLD_SOFT = (182, 149, 86)
TEXT_PRIMARY = (244, 238, 227)
TEXT_MUTED = (158, 177, 196)


def load_ids() -> tuple[str, str, str]:
    data = tomllib.loads((ROOT / "workshop" / "item.toml").read_text(encoding="utf-8"))
    pub = int(data.get("published_file_id", 0))
    beta = int(data.get("beta_published_file_id", 0))
    req_pub = int(data.get("required_public_item", 0))
    req_beta = int(data.get("required_beta_item", 0))
    ct = int(data.get("convenience_tools_id", 0))
    return str(pub or beta), str(req_pub or req_beta), str(ct)


MOD_ID, HARMONY_ID, CONVENIENCE_TOOLS_ID = load_ids()


def load_font(candidates: list[Path | str], size: int) -> ImageFont.FreeTypeFont:
    win_fonts = Path("C:/Windows/Fonts")
    for item in candidates:
        p = Path(item)
        if not p.is_absolute():
            p = win_fonts / p
        if p.is_file():
            return ImageFont.truetype(str(p), size)
    raise FileNotFoundError(f"None of these fonts exist: {candidates}")


def font_serif(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    return load_font(["georgiab.ttf", "timesbd.ttf"] if bold else ["georgia.ttf", "times.ttf"], size)


def font_sans(size: int, weight: str = "regular") -> ImageFont.FreeTypeFont:
    if weight == "bold":
        return load_font(["segoeuib.ttf", "arialbd.ttf"], size)
    if weight == "semibold":
        return load_font(["seguisb.ttf", "segoeuib.ttf"], size)
    return load_font(["segoeui.ttf", "arial.ttf"], size)


def font_mono(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    return load_font(["consolab.ttf", "consola.ttf"] if bold else ["consola.ttf"], size)


def make_gradient_canvas(w: int, h: int) -> Image.Image:
    img = Image.new("RGB", (w, h), BG_TOP)
    px = img.load()
    for y in range(h):
        t = y / max(1, h - 1)
        rgb = tuple(int(BG_TOP[i] * (1 - t) + BG_BOT[i] * t) for i in range(3))
        for x in range(w):
            px[x, y] = rgb
    overlay = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    od = ImageDraw.Draw(overlay)
    od.ellipse((w - 700, -320, w + 260, 560), fill=(68, 190, 174, 24))
    od.ellipse((-300, h - 520, 620, h + 300), fill=(218, 179, 102, 18))
    overlay = overlay.filter(ImageFilter.GaussianBlur(radius=140))
    return Image.alpha_composite(img.convert("RGBA"), overlay).convert("RGB")


def draw_pill(
    d: ImageDraw.ImageDraw,
    x: int,
    y: int,
    text: str,
    bg: tuple[int, int, int],
    fg: tuple[int, int, int],
    outline: tuple[int, int, int] | None = None,
    size: int = 20,
    pad_x: int = 16,
    pad_y: int = 7,
) -> tuple[int, int]:
    f = font_sans(size, "semibold")
    bb = d.textbbox((0, 0), text, font=f)
    tw, th = bb[2] - bb[0], bb[3] - bb[1]
    w, h = tw + pad_x * 2, th + pad_y * 2
    d.rounded_rectangle((x, y, x + w, y + h), radius=h // 2, fill=bg, outline=outline, width=2 if outline else 0)
    d.text((x + pad_x, y + pad_y - bb[1]), text, font=f, fill=fg)
    return w, h


def draw_header(d: ImageDraw.ImageDraw, title: str, subtitle: str) -> None:
    d.rectangle((0, 0, 1920, 6), fill=TEAL)
    d.rectangle((0, 0, 620, 6), fill=GOLD)
    d.text((80, 44), title, font=font_serif(48, bold=True), fill=TEXT_PRIMARY)
    d.text((80, 106), subtitle, font=font_sans(24), fill=TEXT_MUTED)
    draw_pill(d, 1522, 48, "BUILT ON HARMONY  ·  EU4 1.37.5", bg=CARD_BG, fg=GOLD, outline=CARD_BORDER, size=19, pad_x=18, pad_y=8)
    d.line((80, 146, 1840, 146), fill=(44, 62, 82), width=2)


def wrap_text(d: ImageDraw.ImageDraw, text: str, font: ImageFont.FreeTypeFont, max_w: int) -> list[str]:
    words = text.split(" ")
    lines: list[str] = []
    cur = ""
    for word in words:
        trial = f"{cur} {word}".strip()
        if d.textlength(trial, font=font) <= max_w:
            cur = trial
        else:
            if cur:
                lines.append(cur)
            cur = word
    if cur:
        lines.append(cur)
    return lines


def paste_rounded(base: Image.Image, patch: Image.Image, box: tuple[int, int], radius: int = 14) -> None:
    mask = Image.new("L", patch.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, patch.width, patch.height), radius=radius, fill=255)
    base.paste(patch, box, mask)


def fit_cover(im: Image.Image, target_w: int, target_h: int) -> Image.Image:
    src_ratio = im.width / im.height
    dst_ratio = target_w / target_h
    if src_ratio > dst_ratio:
        new_w = int(im.height * dst_ratio)
        x0 = (im.width - new_w) // 2
        im = im.crop((x0, 0, x0 + new_w, im.height))
    else:
        new_h = int(im.width / dst_ratio)
        y0 = (im.height - new_h) // 2
        im = im.crop((0, y0, im.width, y0 + new_h))
    return im.resize((target_w, target_h), Image.Resampling.LANCZOS)


def build_thumbnail_beta() -> Path:
    """Add a clear BETA CHANNEL pill to the Regional Combat cover (< 1 MiB)."""
    base = Image.open(COVER_SRC).convert("RGBA").resize((1024, 1024), Image.Resampling.LANCZOS)
    layer = Image.new("RGBA", base.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    bf = font_sans(30, "bold")
    txt = "BETA CHANNEL"
    bb = d.textbbox((0, 0), txt, font=bf)
    tw, th = bb[2] - bb[0], bb[3] - bb[1]
    pw, ph = tw + 52, 56
    px0, py0 = 1024 - pw - 42, 1024 - ph - 42
    d.rounded_rectangle((px0, py0, px0 + pw, py0 + ph), radius=ph // 2, fill=(168, 92, 24, 240), outline=(238, 198, 122, 240), width=3)
    d.text((px0 + (pw - tw) // 2, py0 + (ph - th) // 2 - bb[1] - 1), txt, font=bf, fill=(255, 248, 236, 255))
    composed = Image.alpha_composite(base, layer).convert("RGB")
    out = OUT / "thumbnail-beta.png"
    composed.quantize(colors=256, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.FLOYDSTEINBERG).save(out, optimize=True)
    assert out.stat().st_size < 1024 * 1024, f"{out.name} exceeds 1 MiB"
    return out


STEAM_PREVIEW_MAX_BYTES = 1024 * 1024


def save_slide(img: Image.Image, out: Path) -> Path:
    """Save a showcase slide under Steam ISteamUGC's 1 MiB preview limit."""
    img.save(out, optimize=True)
    if out.stat().st_size >= STEAM_PREVIEW_MAX_BYTES:
        quantized = img.quantize(colors=256, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
        quantized.save(out, optimize=True)
    assert out.stat().st_size < STEAM_PREVIEW_MAX_BYTES, f"{out.name} exceeds 1 MiB: {out.stat().st_size}"
    return out


def build_01_zone_combat() -> Path:
    img = make_gradient_canvas(1920, 1080)
    d = ImageDraw.Draw(img)
    draw_header(
        d,
        "AUTOMATED REGIONAL DEFENSE & PURSUIT",
        "Give any army an operating radius — it hunts threats, retakes lost provinces, and holds its sector",
    )

    shot = Image.open(RAW / "capture-zone-en.png").convert("RGB")
    # Crop left+center at the exact target aspect ratio (1060:822 = 1212:940)
    # so single_unitpanel's left border is never clipped by fit_cover.
    if shot.size == (1920, 1080):
        shot = shot.crop((0, 118, 1212, 1058))
    sx, sy, sw, sh = 80, 186, 1060, 822
    d.rounded_rectangle((sx - 4, sy - 4, sx + sw + 4, sy + sh + 4), radius=20, fill=CARD_BG, outline=GOLD_SOFT, width=3)
    paste_rounded(img, fit_cover(shot, sw, sh), (sx, sy), radius=16)
    draw_pill(d, sx + 20, sy + 18, "LIVE CAPTURE  ·  Zone Button & Live Map Radius", bg=(20, 34, 48), fg=GOLD, outline=GOLD_SOFT, size=18, pad_x=14, pad_y=6)

    # Right column: 3 priority loop cards
    rx, rw, ch, gap = 1184, 656, 256, 27
    steps = [
        ("PRIORITY 1", "Pursue Visible Enemies", "Immediately hunts down hostile stacks spotted inside the army's assigned province radius — no more chasing tiny AI raiders by hand.", GOLD),
        ("PRIORITY 2", "Retake Lost Provinces", "Once hostile forces are cleared from the zone, marches to unsiege and liberate any occupied provinces you own inside the radius.", TEAL),
        ("PRIORITY 3", "Return to Center", "When the sector is secure and no targets remain, automatically marches back to its home center province ready for the next incursion.", GOLD),
    ]
    for i, (tag, title, desc, accent) in enumerate(steps):
        cy = 186 + i * (ch + gap)
        d.rounded_rectangle((rx, cy, rx + rw, cy + ch), radius=18, fill=CARD_BG, outline=CARD_BORDER, width=2)
        d.rounded_rectangle((rx, cy + 24, rx + 8, cy + ch - 24), radius=4, fill=accent)
        draw_pill(d, rx + 30, cy + 24, tag, bg=CARD_BG_ALT, fg=accent, outline=accent, size=16, pad_x=12, pad_y=4)
        d.text((rx + 30, cy + 72), title, font=font_serif(31, bold=True), fill=TEXT_PRIMARY)
        bf = font_sans(20)
        ly = cy + 120
        for line in wrap_text(d, desc, bf, rw - 60)[:4]:
            d.text((rx + 30, ly), line, font=bf, fill=TEXT_MUTED)
            ly += 31

    return save_slide(img, OUT / "01-zone-combat.png")


def build_02_how_it_works() -> Path:
    img = make_gradient_canvas(1920, 1080)
    d = ImageDraw.Draw(img)
    draw_header(
        d,
        "SIMPLE CONTROLS & PREDICTABLE RULES",
        "Native button right beside the army panel, instant map-preview radius, and zero hidden AI cheats",
    )

    # Top row: 3 control cards
    controls = [
        ("LEFT-CLICK  ·  ZONE", "Toggle On / Off", "Select any land army and left-click Zone to start or stop regional combat centered on its current province.", TEAL),
        ("RIGHT-CLICK  ·  ZONE", "Adjust Radius Live", "Set the operating distance in province hops. Covered provinces highlight on the map and changes apply immediately.", GOLD),
        ("MANUAL ORDER / DEFEAT", "Auto-Cancel Safely", "Issuing a manual move order or losing a battle automatically cancels the task so you always stay in control.", TEAL),
    ]
    cw, ch, gap = 560, 260, 40
    for i, (tag, title, desc, accent) in enumerate(controls):
        x0 = 80 + i * (cw + gap)
        y0 = 188
        d.rounded_rectangle((x0, y0, x0 + cw, y0 + ch), radius=18, fill=CARD_BG, outline=accent, width=2)
        draw_pill(d, x0 + 26, y0 + 26, tag, bg=CARD_BG_ALT, fg=accent, outline=accent, size=16, pad_x=14, pad_y=5)
        d.text((x0 + 26, y0 + 78), title, font=font_serif(30, bold=True), fill=TEXT_PRIMARY)
        bf = font_sans(20)
        ly = y0 + 128
        for line in wrap_text(d, desc, bf, cw - 52)[:4]:
            d.text((x0 + 26, ly), line, font=bf, fill=TEXT_MUTED)
            ly += 30

    # Bottom 2x2 rules grid
    rules = [
        ("Respects Forts & Military Access", "Radius counts adjacent province hops, while every actual march obeys vanilla military access, straits, and fort zone-of-control rules.", GOLD),
        ("Never Interrupts Busy Armies", "Armies already in battle, sieging, retreating, exiled, or running a vanilla game mission are always left untouched.", TEAL),
        ("Clean, Transparent Boundaries", "No fog-of-war cheating, no strength comparisons, no subject detours, and no surprise naval transport embarkations.", TEAL),
        ("Saved Inside Your Campaign", "Assigned regional-combat tasks persist cleanly inside both regular and ironman save games across reloads.", GOLD),
    ]
    rw, rh, rgx, rgy = 860, 232, 40, 28
    for idx, (title, desc, accent) in enumerate(rules):
        col, row = idx % 2, idx // 2
        x0 = 80 + col * (rw + rgx)
        y0 = 492 + row * (rh + rgy)
        d.rounded_rectangle((x0, y0, x0 + rw, y0 + rh), radius=18, fill=CARD_BG, outline=CARD_BORDER, width=2)
        d.rounded_rectangle((x0, y0 + 26, x0 + 8, y0 + rh - 26), radius=4, fill=accent)
        d.text((x0 + 34, y0 + 30), title, font=font_sans(26, "bold"), fill=TEXT_PRIMARY)
        bf = font_sans(21)
        ly = y0 + 82
        for line in wrap_text(d, desc, bf, rw - 68)[:4]:
            d.text((x0 + 34, ly), line, font=bf, fill=TEXT_MUTED)
            ly += 33

    return save_slide(img, OUT / "02-how-it-works.png")


def build_03_install_ecosystem() -> Path:
    img = make_gradient_canvas(1920, 1080)
    d = ImageDraw.Draw(img)
    draw_header(
        d,
        "BUILT ON THE HARMONY ECOSYSTEM",
        "Install Harmony once, then enable Regional Combat and Convenience Tools in your playset",
    )

    cols = [
        ("STEP 1 · INSTALL HARMONY", f"Workshop ID {HARMONY_ID}", "Subscribe to Harmony and copy version.dll next to eu4.exe once. Harmony provides HD CJK fonts, no-restart main menu, measured performance gains, and the sandboxed Lua mod framework.", TEAL),
        ("STEP 2 · ENABLE REGIONAL COMBAT", f"Workshop ID {MOD_ID}", "Subscribe to Regional Combat and enable it in your Paradox Launcher playset (Harmony itself does not need to be in your playset). Select any army to see the Zone button.", GOLD),
        ("ALSO TRY · CONVENIENCE TOOLS", f"Workshop ID {CONVENIENCE_TOOLS_ID}", "One-click country-wide Make States, Abandon States, and Raze in a native EU4 panel — strictly obeying vanilla governing capacity, trade company, and raze rules.", TEAL),
    ]
    bw, bh, gap = 560, 620, 40
    for i, (head, wid_txt, body, accent) in enumerate(cols):
        x0 = 80 + i * (bw + gap)
        y0 = 200
        d.rounded_rectangle((x0, y0, x0 + bw, y0 + bh), radius=20, fill=CARD_BG, outline=accent, width=2)
        draw_pill(d, x0 + 28, y0 + 30, head, bg=CARD_BG_ALT, fg=accent, outline=accent, size=17, pad_x=14, pad_y=6)
        d.text((x0 + 28, y0 + 96), wid_txt, font=font_mono(24, bold=True), fill=TEXT_PRIMARY)
        d.line((x0 + 28, y0 + 144, x0 + bw - 28, y0 + 144), fill=(48, 66, 86), width=1)
        bf = font_sans(22)
        ly = y0 + 172
        for line in wrap_text(d, body, bf, bw - 56)[:10]:
            d.text((x0 + 28, ly), line, font=bf, fill=TEXT_MUTED)
            ly += 36

    # Bottom trust bar
    ty = 884
    d.rounded_rectangle((80, ty, 1840, 984), radius=16, fill=(20, 34, 48), outline=CARD_BORDER, width=2)
    trust = "Steam Windows EU4 1.37.5   ·   Single Player   ·   Sandboxed Lua Extension   ·   Save-Compatible   ·   Vanilla Balance Preserved"
    tf = font_sans(22, "semibold")
    tb = d.textbbox((0, 0), trust, font=tf)
    d.text(((1920 - (tb[2] - tb[0])) // 2, ty + 36), trust, font=tf, fill=TEXT_PRIMARY)

    return save_slide(img, OUT / "03-install-ecosystem.png")


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for fn in [build_thumbnail_beta, build_01_zone_combat, build_02_how_it_works, build_03_install_ecosystem]:
        path = fn()
        print(f"Built {path.relative_to(ROOT)} ({path.stat().st_size / 1024:.1f} KB)")


if __name__ == "__main__":
    main()
