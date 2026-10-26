# Native UI resources

`interface/unitpanel_main.gui` is copied from the isolated test stage. Only the
custom regional-combat controls were changed, and a separate
`regional_combat_button_glow` icon was added at the existing RC button position
`x=464, y=325`. Original game controls retain their layout.

Version 0.2.3 adds `rc_settings_background`, before the editor's text and buttons
in draw order. Install both `unitpanel_main.gui` and `regional_combat.gfx`; the
new GFX resource reuses the game's `tiles_dialog.dds` as a 330x150 framed surface.
No additional texture is distributed. Native visibility follows the editor
draft; the background button has no command subscription and consumes map clicks.

`localisation/source.zh.json` is the editable UTF-8 Chinese source. The shipped
`localisation/rc_l_english.yml` is UTF-8 with BOM and an English localization
header. Its values transport the Chinese font-plugin escape bytes as Windows-1252
Unicode characters, then encode those characters as UTF-8. This matches the
enabled Chinese mod `2976470733/localisation/00_lanfang_l_english.yml`: its
`PROV4790` value begins with bytes `10 C3 83 52 10 6F E2 80 9A`. The output will
look unusual in a text editor; edit the readable JSON and regenerate it.

Raw escape bytes in a localization file were rejected by the live game's
`ConvertUTF.cpp:555` UTF-8 conversion. Direct native text calls still require
those raw bytes, so only the file generation path performs the extra CP1252
to UTF-8 conversion. Plain Chinese UTF-8 is not the format found in this mod.

The encoder follows the original
[EU4dll escape_tool.cpp](https://github.com/matanki-saito/EU4dll/blob/master/Plugin64/escape_tool.cpp)
`convertWideTextToEscapedText` high/low byte escape algorithm. It supports only
printable ASCII and CJK Unified Ideographs U+4E00 through U+9FFF. Other Unicode
ranges are rejected. The title and radius prefix use the same encoder for the
native text setter; `区域战斗` is 12 bytes and `半径 1000000` is 14 bytes.

From the native crate directory, regenerate and verify with:

```powershell
cargo test --lib localization::tests::regenerate_resource -- --ignored
cargo test --lib localization::tests
```

The regular tests check independent escape vectors, all supported Chinese code
points against the upstream decoder arithmetic, string capacity, resource byte
identity, the captured mod sample, valid UTF-8 file encoding, and the GUI
localization/glow references. Direct title/radius and corrected button labels
passed isolated native tests. The shortened `区域` label fits on one line.
The static tooltip did not appear in the historical PID 58088 live test.
Version 0.2.3 fills the native panel tooltip result for our bound button only.
`tooltip_lines` are encoded directly into native text, joined with line breaks,
and preceded by the game's gold-title formatting. The native string append
routine copies the bytes using the game allocator; no Rust allocation is passed
to the game's destructor. The delayed section remains empty.
The resources are installed in the production native layout.

## Enabled-state appearance

The compact entry button now reads `区域`; the settings title and tooltip retain
`区域战斗`. This avoids wrapping four Chinese characters in the original 48-pixel
button resource. Its current position remains unchanged because the proposed
interior slot at x378/y201 overlaps the native rebel-suppression icon/text row.

The independent enabled icon uses the exact native forced-march glow resource,
`GFX_unitpanel_button_large_glow`. The 1920x48 atlas contains forty 48x48 frames:
a fine gold/white rectangular edge with small white lights moving around it.
It is a subtle border animation, not a large luminous ring. The sprite definition
uses 20 fps, looping, and `play_on_show=yes`.

Frozen-binary inspection recovered `show(this)` at RVA `0x1585E80`: when
`this+0x1E1` is zero, it sets visibility `+0xC5` to one, clears `+0x194`, and
calls the underlying sprite (`this+0x168`) virtual slot `+0x60`. Hide at
`0x1585EB0` clears visibility and calls sprite slot `+0x68`. The native
forced-march update uses these same icon show/hide slots, with no separate
animation-start call. Its panel update calls the selected method each frame;
our code calls it when the desired visibility differs, preserving the tested
behavior rather than changing animation frequency without evidence.

The isolated native test confirmed show changed `+0xC5` from zero to one,
remained one while enabled, and manual override changed it back to zero.
This proves the native activation path and visibility state, **not** that the
moving light was visually verified in the running game. Enabled/disabled and
time-separated screenshots are still needed for that claim.
