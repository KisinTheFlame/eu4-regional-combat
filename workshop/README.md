# Workshop publication

Regional Combat maintains two Steam Workshop channels aligned with Harmony:

- **Beta channel** (`beta_published_file_id = 3837793510`): requires Harmony beta (`3837775887`).
- **Public channel** (`published_file_id = 0` until Harmony 1.0.0 launch day): will be created alongside Harmony 1.0.0 and Convenience Tools so all three launch fresh together and form an official Workshop collection.

## Localized titles and descriptions

Configured in [workshop.toml](workshop.toml) (beta appends ` (Beta)` automatically):

| Steam language | Title | Description |
| --- | --- | --- |
| English | Regional Combat · powered by Harmony | [description.english.bbcode](description.english.bbcode) |
| Simplified Chinese | 区域战斗 · 由 Harmony 驱动 | [description.schinese.bbcode](description.schinese.bbcode) |
| Traditional Chinese | 區域戰鬥 · 由 Harmony 驅動 | [description.tchinese.bbcode](description.tchinese.bbcode) |
| Japanese | 地域戦闘 Regional Combat · powered by Harmony | [description.japanese.bbcode](description.japanese.bbcode) |
| Korean (`koreana`) | 지역 전투 Regional Combat · powered by Harmony | [description.korean.bbcode](description.korean.bbcode) |

## Media generation

Run `python workshop/media/build.py` to generate the beta cover (`thumbnail-beta.png`, < 1 MiB) and three 1920×1080 showcase slides (`01-zone-combat.png`, `02-how-it-works.png`, `03-install-ecosystem.png`, each < 1 MiB) into `target/workshop-media/` from `mod/thumbnail.png` and clean captures in `workshop/media/raw/`. Generated slides are not tracked in Git.

## Packaging and uploading

Use [upload.ps1](upload.ps1) to build covers and slides, validate and package `mod/`, stamp channel-specific `descriptor.mod` metadata (`Regional Combat` vs `Regional Combat (Beta)`), and upload through the signed-in desktop Steam client via `eu4-harmony workshop` (no SteamCMD):

```powershell
# Dry-run beta packaging (no Steam call):
.\workshop\upload.ps1 -Channel beta -DryRun

# Update the existing beta Workshop item (3837793510) and sync localized pages, slides, tags & required items:
.\workshop\upload.ps1 -Channel beta -Note "Update beta build" -SyncPage

# On Harmony 1.0.0 launch day: create the new private public item and record its ID in workshop.toml and item.toml:
.\workshop\upload.ps1 -Channel public -Create

# After backfilling all three public IDs across item.toml, workshop.toml, READMEs, and descriptions:
.\workshop\upload.ps1 -Channel public -Note "Initial public release for Harmony 1.0.0" -SyncPage

# Sync page metadata only or inspect live item status:
eu4-harmony workshop sync-page --config workshop\workshop.toml --channel beta
eu4-harmony workshop status --config workshop\workshop.toml --channel beta
```
