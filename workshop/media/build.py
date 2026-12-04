#!/usr/bin/env python3
"""Build bilingual (EN/ZH) Steam Workshop covers and 16:9 showcase slides for Regional Combat.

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
TEXT_ZH_SUB = (216, 226, 238)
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


def font_zh(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    return load_font(["msyhbd.ttc", "simhei.ttf"] if bold else ["msyh.ttc", "simsun.ttc"], size)


def font_zh_heading(size: int) -> ImageFont.FreeTypeFont:
    harmony_serif = ROOT.parent / "eu4-harmony" / "fonts" / "simp_chinese_default_heading.ttf"
    return load_font([harmony_serif, "msyhbd.ttc", "simhei.ttf"], size)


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
    *,
    bg: tuple[int, int, int],
    fg: tuple[int, int, int],
    outline: tuple[int, int, int] | None = None,
    size: int = 18,
    pad_x: int = 16,
    pad_y: int = 6,
    cjk: bool = False,
) -> tuple[int, int]:
    f = font_zh(size, bold=True) if cjk else font_sans(size, "semibold")
    bb = d.textbbox((0, 0), text, font=f)
    tw, th = bb[2] - bb[0], bb[3] - bb[1]
    w, h = tw + pad_x * 2, th + pad_y * 2
    d.rounded_rectangle((x, y, x + w, y + h), radius=h // 2, fill=bg, outline=outline, width=2 if outline else 0)
    d.text((x + pad_x, y + pad_y - bb[1]), text, font=f, fill=fg)
    return w, h


def draw_bilingual_header(
    d: ImageDraw.ImageDraw,
    en_title: str,
    zh_title: str,
    zh_sub: str,
    en_sub: str,
    badge: str = "POWERED BY HARMONY  ·  EU4 1.37.5",
) -> None:
    d.rectangle((0, 0, 1920, 6), fill=TEAL)
    d.rectangle((0, 0, 620, 6), fill=GOLD)

    bf = font_sans(18, "semibold")
    bw = d.textlength(badge, font=bf)
    bx = 1920 - 80 - int(bw) - 34
    d.rounded_rectangle((bx, 42, 1920 - 80, 82), radius=20, fill=(24, 42, 58), outline=CARD_BORDER, width=2)
    d.text((bx + 17, 50), badge, font=bf, fill=GOLD)

    ef = font_serif(42, bold=True)
    zf = font_zh_heading(40)
    d.text((80, 38), en_title, font=ef, fill=TEXT_PRIMARY)
    ew = int(d.textlength(en_title, font=ef))
    sep = "  ·  "
    d.text((80 + ew, 38), sep, font=ef, fill=GOLD)
    sw = int(d.textlength(sep, font=ef))
    d.text((80 + ew + sw, 39), zh_title, font=zf, fill=GOLD)

    zsf = font_zh(21)
    esf = font_sans(20)
    d.text((80, 99), zh_sub, font=zsf, fill=TEXT_ZH_SUB)
    zw = int(d.textlength(zh_sub, font=zsf))
    d.text((80 + zw + 16, 100), "|", font=esf, fill=(84, 106, 130))
    d.text((80 + zw + 36, 101), en_sub, font=esf, fill=TEXT_MUTED)
    d.line((80, 144, 1840, 144), fill=(44, 62, 84), width=2)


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


def wrap_cjk(d: ImageDraw.ImageDraw, text: str, font: ImageFont.FreeTypeFont, max_w: int) -> list[str]:
    no_start = set("。，、；：！？）》」』.,;:!?)")
    lines: list[str] = []
    cur = ""
    for ch in text:
        trial = cur + ch
        if d.textlength(trial, font=font) <= max_w:
            cur = trial
        else:
            if ch in no_start and len(cur) > 1:
                lines.append(cur[:-1])
                cur = cur[-1] + ch
            else:
                if cur:
                    lines.append(cur)
                cur = ch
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
    """Add a clear bilingual BETA badge to the Regional Combat cover (< 1 MiB)."""
    base = Image.open(COVER_SRC).convert("RGBA").resize((1024, 1024), Image.Resampling.LANCZOS)
    layer = Image.new("RGBA", base.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    bf = font_zh(28, bold=True)
    txt = "BETA · 测试版"
    bb = d.textbbox((0, 0), txt, font=bf)
    tw, th = bb[2] - bb[0], bb[3] - bb[1]
    pw, ph = tw + 52, 56
    px0, py0 = 1024 - pw - 42, 1024 - ph - 42
    d.rounded_rectangle((px0, py0, px0 + pw, py0 + ph), radius=ph // 2, fill=(168, 92, 24, 240), outline=(238, 198, 122, 240), width=3)
    d.text((px0 + (pw - tw) // 2 - bb[0], py0 + (ph - th) // 2 - bb[1] - 1), txt, font=bf, fill=(255, 248, 236, 255))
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
    draw_bilingual_header(
        d,
        "REGIONAL COMBAT",
        "区域自动作战",
        "给陆军划定作战半径，自动追敌、收复失地、肃清后回防中心",
        "Assign any army a radius — hunts threats, retakes land, holds its sector",
    )

    shot = Image.open(RAW / "capture-zone-en.png").convert("RGB")
    if shot.size == (1920, 1080):
        shot = shot.crop((0, 154, 1212, 1058))
    sx, sy, sw, sh = 80, 184, 1040, 824
    d.rounded_rectangle((sx - 4, sy - 4, sx + sw + 4, sy + sh + 4), radius=20, fill=CARD_BG, outline=GOLD_SOFT, width=3)
    paste_rounded(img, fit_cover(shot, sw, sh), (sx, sy), radius=16)
    draw_pill(d, sx + 20, sy + 18, "LIVE CAPTURE · Zone 按钮与实时范围", bg=(20, 34, 48), fg=GOLD, outline=GOLD_SOFT, size=17, pad_x=14, pad_y=6, cjk=True)

    # Right column: 3 bilingual priority loop cards
    rx, rw, ch, gap = 1156, 684, 258, 25
    steps = [
        (
            "PRIORITY 1 · 优先级一",
            "自动追击可见敌军",
            "Pursue Visible Enemies",
            "作战半径内发现敌对部队立即主动追击，告别满地图手追小股敌军。",
            "Immediately hunts hostile stacks spotted inside the assigned radius.",
            GOLD,
        ),
        (
            "PRIORITY 2 · 优先级二",
            "自动收复本国失地",
            "Retake Lost Provinces",
            "范围内敌军清空后，自动前往解围并收复被敌人占领的本国省份。",
            "Once threats are cleared, marches to liberate your occupied provinces.",
            TEAL,
        ),
        (
            "PRIORITY 3 · 优先级三",
            "空闲返回中心驻守",
            "Return to Home Center",
            "区域安全且无目标时，自动回到最初划定的中心省份待命迎击下次入侵。",
            "Marches back to its fixed center province when the sector is quiet.",
            GOLD,
        ),
    ]
    for i, (tag, zh_t, en_t, zh_d, en_d, accent) in enumerate(steps):
        cy = 184 + i * (ch + gap)
        d.rounded_rectangle((rx, cy, rx + rw, cy + ch), radius=18, fill=CARD_BG, outline=CARD_BORDER, width=2)
        d.rounded_rectangle((rx, cy + 24, rx + 8, cy + ch - 24), radius=4, fill=accent)
        draw_pill(d, rx + 28, cy + 20, tag, bg=CARD_BG_ALT, fg=accent, outline=accent, size=15, pad_x=12, pad_y=4, cjk=True)

        zf = font_zh(27, bold=True)
        ef = font_serif(22, bold=True)
        d.text((rx + 28, cy + 62), zh_t, font=zf, fill=TEXT_PRIMARY)
        zw = int(d.textlength(zh_t, font=zf))
        d.text((rx + 28 + zw + 14, cy + 68), f"·  {en_t}", font=ef, fill=accent)

        zbf = font_zh(19)
        ly = cy + 108
        for line in wrap_cjk(d, zh_d, zbf, rw - 56)[:2]:
            d.text((rx + 28, ly), line, font=zbf, fill=TEXT_ZH_SUB)
            ly += 29
        ebf = font_sans(18)
        ly += 6
        for line in wrap_text(d, en_d, ebf, rw - 56)[:2]:
            d.text((rx + 28, ly), line, font=ebf, fill=TEXT_MUTED)
            ly += 25

    return save_slide(img, OUT / "01-zone-combat.png")


def build_02_how_it_works() -> Path:
    img = make_gradient_canvas(1920, 1080)
    d = ImageDraw.Draw(img)
    draw_bilingual_header(
        d,
        "CONTROLS & RULES",
        "操作直观 · 规则克制",
        "陆军面板原生按钮，地图实时高亮范围，严格遵守原版行军与战争迷雾",
        "Native army-panel button, live map highlight, zero hidden AI cheats",
    )

    # Top row: 3 bilingual control cards
    controls = [
        (
            "左键「区域」 · LEFT-CLICK ZONE",
            "一键开关区域作战",
            "Toggle On / Off",
            "选中任意陆军，左键「区域」即以当前省份为中心开启或关闭。",
            "Select any land army and left-click Zone to start or stop around its province.",
            TEAL,
        ),
        (
            "右键「区域」 · RIGHT-CLICK ZONE",
            "实时调整作战半径",
            "Adjust Radius Live",
            "按步数设定半径，地图实时高亮覆盖省份，改动即生效。",
            "Set radius in province hops with live map highlight; changes apply immediately.",
            GOLD,
        ),
        (
            "手动下令 / 战败 · MANUAL / DEFEAT",
            "自动解除绝不抢控",
            "Auto-Cancel Safely",
            "手动下令或战败时自动解除任务，控制权始终由你掌控。",
            "Manual move orders or battle defeats cancel the task so you stay in control.",
            TEAL,
        ),
    ]
    cw, ch, gap = 560, 276, 40
    for i, (tag, zh_t, en_t, zh_d, en_d, accent) in enumerate(controls):
        x0 = 80 + i * (cw + gap)
        y0 = 184
        d.rounded_rectangle((x0, y0, x0 + cw, y0 + ch), radius=18, fill=CARD_BG, outline=accent, width=2)
        draw_pill(d, x0 + 24, y0 + 20, tag, bg=CARD_BG_ALT, fg=accent, outline=accent, size=14, pad_x=12, pad_y=5, cjk=True)
        d.text((x0 + 24, y0 + 62), zh_t, font=font_zh(26, bold=True), fill=TEXT_PRIMARY)
        d.text((x0 + 24, y0 + 98), en_t, font=font_serif(20, bold=True), fill=accent)

        zbf = font_zh(18)
        ly = y0 + 134
        for line in wrap_cjk(d, zh_d, zbf, cw - 48)[:2]:
            d.text((x0 + 24, ly), line, font=zbf, fill=TEXT_ZH_SUB)
            ly += 27
        ebf = font_sans(17)
        ly += 6
        for line in wrap_text(d, en_d, ebf, cw - 48)[:2]:
            d.text((x0 + 24, ly), line, font=ebf, fill=TEXT_MUTED)
            ly += 23

    # Bottom 2x2 bilingual rules grid
    rules = [
        (
            "遵守要塞控制区与通行权",
            "Respects Forts & Access",
            "范围按相邻步数计算，实际行军严格遵循原版通行权、海峡封锁与要塞控制区。",
            "Every march obeys vanilla military access, strait blockades, and fort ZOC.",
            GOLD,
        ),
        (
            "不打断忙碌部队 · 支持带跟随军",
            "Leaves Busy Armies Alone",
            "自动跳过战斗、围城、撤退、流亡、附着他军或原版任务中部队；有盟友跟随仍可下令。",
            "Never interrupts combat, sieges, retreats, exiled, attached, or vanilla-mission armies.",
            TEAL,
        ),
        (
            "透明克制 · 无作弊逻辑",
            "Clean, Transparent Boundaries",
            "不开视野作弊、不比较双方兵力、不绕路帮属国、不擅自登运输船。",
            "No fog-of-war cheating, no strength checks, no subject detours, no naval embarkation.",
            TEAL,
        ),
        (
            "随存档保存 · 普通与铁人通用",
            "Persists Inside Your Save",
            "每支军队的开关、固定中心与半径写入存档，读档后无缝恢复。",
            "Assigned sector tasks survive reloads cleanly in both regular and ironman saves.",
            GOLD,
        ),
    ]
    rw, rh, rgx, rgy = 860, 238, 40, 26
    for idx, (zh_t, en_t, zh_d, en_d, accent) in enumerate(rules):
        col, row = idx % 2, idx // 2
        x0 = 80 + col * (rw + rgx)
        y0 = 496 + row * (rh + rgy)
        d.rounded_rectangle((x0, y0, x0 + rw, y0 + rh), radius=18, fill=CARD_BG, outline=CARD_BORDER, width=2)
        d.rounded_rectangle((x0, y0 + 24, x0 + 8, y0 + rh - 24), radius=4, fill=accent)

        zf = font_zh(24, bold=True)
        ef = font_sans(19, "semibold")
        d.text((x0 + 30, y0 + 24), zh_t, font=zf, fill=TEXT_PRIMARY)
        zw = int(d.textlength(zh_t, font=zf))
        d.text((x0 + 30 + zw + 14, y0 + 29), f"·  {en_t}", font=ef, fill=accent)

        zbf = font_zh(19)
        ly = y0 + 72
        for line in wrap_cjk(d, zh_d, zbf, rw - 60)[:2]:
            d.text((x0 + 30, ly), line, font=zbf, fill=TEXT_ZH_SUB)
            ly += 30
        ebf = font_sans(18)
        ly += 8
        for line in wrap_text(d, en_d, ebf, rw - 60)[:2]:
            d.text((x0 + 30, ly), line, font=ebf, fill=TEXT_MUTED)
            ly += 25

    return save_slide(img, OUT / "02-how-it-works.png")


def build_03_install_ecosystem() -> Path:
    img = make_gradient_canvas(1920, 1080)
    d = ImageDraw.Draw(img)
    draw_bilingual_header(
        d,
        "HARMONY ECOSYSTEM",
        "和鸣生态 · 两步启用",
        "安装一次和鸣 Harmony，在启动器播放集启用区域战斗与便捷工具",
        "Install Harmony once, then enable Regional Combat and Convenience Tools",
    )

    cols = [
        (
            "STEP 1 · 安装和鸣框架",
            f"Workshop ID {HARMONY_ID}",
            "订阅和鸣 Harmony，按其页面说明复制 version.dll 到 eu4.exe 同级目录（仅需一次）。同时获得高清中日韩字体、免重启回主菜单与性能提速。",
            "Subscribe to Harmony and copy version.dll next to eu4.exe once for HD CJK fonts, no-restart menu, faster ticks & sandboxed Lua mods.",
            TEAL,
        ),
        (
            "STEP 2 · 启用区域战斗",
            f"Workshop ID {MOD_ID}",
            "订阅「区域战斗」并在 Paradox 启动器播放集中勾选启用（和鸣本体不需要放进播放集）。进游戏选中任意陆军，面板按钮区即可看到「区域」。",
            "Subscribe to Regional Combat and enable it in your playset (Harmony itself needs no playset slot). Select any army to see the Zone button.",
            GOLD,
        ),
        (
            "生态搭档 · 便捷工具",
            f"Workshop ID {CONVENIENCE_TOOLS_ID}",
            "原生窗口一键全国设立直辖州、取消直辖州与焚掠，按发展度排序、不超行政容量、自动跳过贸易公司州，严格遵循全部原版规则。",
            "One-click country-wide Make States, Abandon States, and Raze in a native EU4 panel — strictly obeying governing capacity & vanilla rules.",
            TEAL,
        ),
    ]
    bw, bh, gap = 560, 464, 40
    for i, (head, wid_txt, zh_b, en_b, accent) in enumerate(cols):
        x0 = 80 + i * (bw + gap)
        y0 = 248
        d.rounded_rectangle((x0, y0, x0 + bw, y0 + bh), radius=20, fill=CARD_BG, outline=accent, width=2)
        draw_pill(d, x0 + 28, y0 + 28, head, bg=CARD_BG_ALT, fg=accent, outline=accent, size=17, pad_x=14, pad_y=6, cjk=True)
        d.text((x0 + 28, y0 + 94), wid_txt, font=font_mono(24, bold=True), fill=TEXT_PRIMARY)
        d.line((x0 + 28, y0 + 140, x0 + bw - 28, y0 + 140), fill=(48, 66, 86), width=1)

        zbf = font_zh(21)
        ly = y0 + 168
        for line in wrap_cjk(d, zh_b, zbf, bw - 56)[:6]:
            d.text((x0 + 28, ly), line, font=zbf, fill=TEXT_ZH_SUB)
            ly += 35

        ly += 18
        ebf = font_sans(19)
        for line in wrap_text(d, en_b, ebf, bw - 56)[:6]:
            d.text((x0 + 28, ly), line, font=ebf, fill=TEXT_MUTED)
            ly += 29

    # Bottom bilingual trust bar
    ty = 796
    d.rounded_rectangle((80, ty, 1840, ty + 142), radius=16, fill=(20, 34, 48), outline=CARD_BORDER, width=2)
    zh_trust = "Steam Windows EU4 1.37.5   ·   单人模式   ·   沙箱化 Lua 扩展   ·   兼容普通与铁人存档   ·   原版平衡不变"
    en_trust = "Steam Windows EU4 1.37.5  ·  Single Player  ·  Sandboxed Lua Extension  ·  Save-Compatible  ·  Vanilla Rules Preserved"
    zf = font_zh(22, bold=True)
    ef = font_sans(19)
    zb = d.textbbox((0, 0), zh_trust, font=zf)
    eb = d.textbbox((0, 0), en_trust, font=ef)
    d.text(((1920 - (zb[2] - zb[0])) // 2, ty + 34), zh_trust, font=zf, fill=TEXT_PRIMARY)
    d.text(((1920 - (eb[2] - eb[0])) // 2, ty + 82), en_trust, font=ef, fill=TEXT_MUTED)

    return save_slide(img, OUT / "03-install-ecosystem.png")


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for fn in [build_thumbnail_beta, build_01_zone_combat, build_02_how_it_works, build_03_install_ecosystem]:
        path = fn()
        print(f"Built {path.relative_to(ROOT)} ({path.stat().st_size / 1024:.1f} KB)")


if __name__ == "__main__":
    main()
