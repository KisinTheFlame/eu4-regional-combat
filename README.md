# Regional Combat

English | [简体中文](README.zh-CN.md)

**Automated regional army defense, pursuit, and reconquest for Europa Universalis IV 1.37.5 — built on [Harmony](https://github.com/KisinTheFlame/eu4-harmony).**

![Regional Combat in-game screenshot](workshop/media/raw/capture-zone-en.png)

Select any land army, click **Zone** on the army panel's button bar, and let it patrol its assigned sector automatically — hunting visible enemies inside its radius, retaking your occupied provinces once threats are cleared, and returning to its center when idle.

## Features

- **Left-click `Zone`**: Toggle regional combat on or off for the selected army, anchored at its current province.
- **Right-click `Zone`**: Open the settings window to adjust the operating radius (in adjacent province hops, default 5; hold `Shift` for ±5 or `Ctrl` for ±10) while previewing covered provinces live on the map. Changes apply immediately.
- **Clear 3-step priority loop**:
  1. Pursue visible hostile armies inside the assigned radius.
  2. Retake your occupied provinces inside the assigned radius.
  3. Return to the army's fixed center province when the sector is secure.
- **Predictable, vanilla-respecting rules**:
  - Range counts adjacent province hops; marching obeys vanilla military access, strait blockades, and fort zone-of-control rules.
  - Never overrides armies currently in combat, sieging, retreating, exiled, movement-locked, attached to another army, or executing a vanilla mission.
  - Giving a manual move order or losing a battle automatically cancels the task.
  - No fog-of-war cheating, no strength comparisons, no subject detours, and no surprise naval embarkations.
- **Save-compatible**: Army tasks (enabled flag, center province, and radius) are stored inside your save game via Harmony's extension save-data API.
- **Multilingual UI**: English, Simplified Chinese, and Traditional Chinese, selected automatically by Harmony's language (other languages fall back to English).

## Requirements & Installation

1. Install **[Harmony](https://steamcommunity.com/sharedfiles/filedetails/?id=3837775887)** (`1.0.0` or later, [GitHub](https://github.com/KisinTheFlame/eu4-harmony)) and copy its `version.dll` next to `eu4.exe` once as Harmony's instructions describe.
2. Subscribe to **[Regional Combat](https://steamcommunity.com/sharedfiles/filedetails/?id=3837793510)** on the Steam Workshop and enable it in your Paradox Launcher playset.
3. Single player only on Steam Windows EU4 1.37.5.

Also from the Harmony ecosystem: **[Convenience Tools](https://steamcommunity.com/sharedfiles/filedetails/?id=3838535796)** ([GitHub](https://github.com/KisinTheFlame/eu4-convenience-tools)) — one-click country-wide Make States, Abandon States, and Raze.

## Repository Layout

| Path | Purpose |
| --- | --- |
| `mod/` | Playable Paradox mod (`descriptor.mod`, cover `thumbnail.png`, Harmony extension) |
| `mod/eu4-harmony/manifest.toml` | Harmony extension manifest (`id`, `api_version`, capabilities) |
| `mod/eu4-harmony/lua/core.lua` | Pure daily decision core (attack, reconquest, return) |
| `mod/eu4-harmony/lua/world.lua` | Game-state snapshot builder using Harmony capabilities |
| `mod/eu4-harmony/lua/main.lua` | Task lifecycle, `Zone` toggle & radius dialog, live map preview, save persistence |
| `mod/eu4-harmony/ui/` | Native army-panel attached button definition |
| `mod/eu4-harmony/localisation/` | English, Simplified Chinese, and Traditional Chinese localisation |
| `mod/eu4-harmony/tests/` | Automated Lua unit and fake-game integration tests |
| `workshop/` | Dual-channel Steam Workshop config, 5-language BBCode descriptions, showcase builder, and upload script |

## Development

Using `eu4-harmony.exe` from [Harmony Releases](https://github.com/KisinTheFlame/eu4-harmony/releases):

```powershell
eu4-harmony check mod            # validate manifest, Lua, UI, and localisation
eu4-harmony test mod             # run core_test.lua and mod_test.lua
eu4-harmony reload --watch mod   # live-reload Lua and localisation while EU4 is running
eu4-harmony types mod            # regenerate LuaLS type definitions
eu4-harmony link mod             # register mod/ in your local Paradox mod folder
```

See [workshop/README.md](workshop/README.md) for Workshop media generation and dual-channel uploading, and [CHANGELOG.md](CHANGELOG.md) for release history.

## License

Licensed under the [MIT License](LICENSE).
