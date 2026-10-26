# Copy installation 0.3.0 — 2026-10-26

The player archive contains eight files: the root launcher named `eu4.exe`,
the approved unrestricted baseline at `regional-combat/bin/eu4.exe`, the native
DLL, three GUI/localization resources, short Chinese instructions and combined
dependency notices. No Cargo.lock, source JSON, example configuration, developer
README, manifest, personal paths, game assets, DLC or font plugin is shipped.
The publisher manifest is generated outside the player directory.

The default launcher discovers its own installation root and the Windows
Documents known folder, honors an existing userdir.txt, and generates internal
configuration in the detected user directory. Resources are shared through
native directory junctions; root runtime files are synchronized into the private
child directory. The per-game mutex covers preparation and initialization.
Existing `--config` developer workflows remain supported.

Validation:

- Locked offline all-target tests: 65 library and 14 launcher tests passed;
  one explicit resource generation test remains ignored. Release build passed.
- Native junction test reads the original file through the new junction,
  permits reuse of the same target, rejects a different target, and confirms
  removing the junction preserves the source.
- Copying the player files into the isolated existing game layout required no
  new manual configuration. It honored that layout's existing test userdir.
- PID 74628 successfully initialized the enhanced game, displayed the Chinese
  main menu and loaded Ethiopia 1445-03-02. The regional button, gold Chinese
  tooltip, map preview and dark framed radius editor were visually verified.
  The paused game was closed without saving.
- A separate directory with a Chinese path and no configuration/userdir file
  passed `--check` and resolved the actual Documents/Paradox Interactive/Europa
  Universalis IV user directory. This was a preparation check, not a second
  full gameplay test. Logs are under the original analysis workspace's
  `work/portable-default-check.json` and `work/portable-check3.json`.
- A second check while PID 74628 was active refused the running child before
  preparation; no attach-to-existing-process path was introduced.
- Final packaged binaries were copied over the same test layout again. PID
  21220 successfully reused the generated layout and previous readiness record,
  loaded plugin64.dll and the enhancement DLL, and displayed the Chinese main
  menu. The test instance was then closed. The final ZIP was verified to contain
  exactly eight files with eu4.exe at its root; all files match the external
  publisher hash manifest. Archive size: 16,820,687 bytes.

Keeping the child named eu4.exe and exposing its resources beside it is required
by this tested environment. Renaming the child prevented the existing Chinese
plugin from loading; a child with DLLs alone exited before initialization. Those
experimental layouts are not the distributed design.

The copy package does not back up files before Explorer overwrites them. The
player instructions say so and explain optional backup and Steam file validation
for restoration. The current layout requires a local drive supporting junctions
and write access to the installed enhancement directory. Existing UI-overhaul
mods, network paths and arbitrary game/plugin combinations have not been tested.
Steam argument forwarding tests pass; this validation launched the root entry
directly, not through the Steam UI. The production 0.2.3 installation was not
overwritten as part of preparing this distributable.
