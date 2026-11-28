# Workshop publication

Regional Combat maintains two Steam Workshop channels aligned with Harmony:

- **Beta channel** (`beta_published_file_id = 3837793510`): requires Harmony beta (`3837775887`).
- **Public channel** (`published_file_id = 0` until Harmony 1.0.0 launch day): will be created alongside Harmony 1.0.0 and Convenience Tools so all three launch fresh together and form an official Workshop collection.

## Localized titles and descriptions

| Steam language | Title | Description |
| --- | --- | --- |
| English | Regional Combat — Automated Army Patrol & Defense Zone (Harmony) | [description.english.bbcode](description.english.bbcode) |
| Simplified Chinese | 区域战斗 Regional Combat — 划定作战半径 · 自动追敌收复失地（和鸣 Harmony 生态） | [description.schinese.bbcode](description.schinese.bbcode) |
| Traditional Chinese | 區域戰鬥 Regional Combat — 劃定作戰半徑 · 自動追敵收復失地（和鳴 Harmony 生態） | [description.tchinese.bbcode](description.tchinese.bbcode) |
| Japanese | Regional Combat — 指定範囲の自動追撃・領土奪還（Harmony 対応） | [description.japanese.bbcode](description.japanese.bbcode) |
| Korean | Regional Combat — 지정 구역 자동 추격 · 영토 수복 (Harmony) | [description.korean.bbcode](description.korean.bbcode) |

## Media generation

Run `python workshop/media/build.py` to generate the beta cover (`thumbnail-beta.png`, < 1 MiB) and three 1920×1080 showcase slides (`01-zone-combat.png`, `02-how-it-works.png`, `03-install-ecosystem.png`) into `target/workshop-media/` from `mod/thumbnail.png` and clean captures in `workshop/media/raw/`. Generated slides are not tracked in Git.

## Packaging and uploading

Use [upload.ps1](upload.ps1) to build covers, validate and package `mod/`, stamp channel-specific `descriptor.mod` metadata (`Regional Combat` vs `Regional Combat (Beta)`), and generate a safe SteamCMD VDF (which never overwrites localized titles, descriptions, or visibility on updates):

```powershell
# Dry-run beta packaging and VDF generation (no SteamCMD call):
.\workshop\upload.ps1 -Channel beta -DryRun

# Update the existing beta Workshop item (3837793510):
.\workshop\upload.ps1 -Channel beta -User <steam-login> -Note "Update beta build"

# On Harmony 1.0.0 launch day: create the new private public item and record its ID in workshop/item.toml:
.\workshop\upload.ps1 -Channel public -User <steam-login> -Create

# After backfilling all three public IDs across item.toml, READMEs, and descriptions:
.\workshop\upload.ps1 -Channel public -User <steam-login> -Note "Initial public release for Harmony 1.0.0"
```

Then set Steam **Required Items** to Harmony's public ID, apply all 5 localized titles/descriptions + 3 showcase slides, and switch visibility to Public together with Harmony 1.0.0 and Convenience Tools.
