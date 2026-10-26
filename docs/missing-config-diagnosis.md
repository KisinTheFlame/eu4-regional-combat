# Configuration error investigation — 2026-10-26

The user supplied a dialog titled `ERROR !` with the exact message
`Unable to locate the configuration file`. Its origin remains unconfirmed.
This is different from the regional-combat launcher's `EU4 Regional Combat`
dialog and `config: ... (os error 2)` diagnostic. Do not claim the change below
fixes the user's screenshot, and do not publish a replacement package as a
confirmed fix before obtaining the affected environment or its component files.

A separate defect was reproduced by copying only the released 0.3.0 entry to a
fresh directory and running `eu4.exe --check`: missing bundled game files made
the launcher fall back to a nonexistent legacy JSON configuration. A partial new
installation could also select a stale old JSON file. Default selection now
requires a real legacy config and no new-layout directory to use that old mode;
otherwise a missing bundled game produces a Chinese incomplete-install message
with the missing relative path and actual entry directory. Explicit `--config`
behavior is unchanged.

Regression invocation from `native/`:

```powershell
./tests/copy-layout.ps1 -Launcher ./target/release/regional-combat.exe
```

The entry-only case failed before the fix with `config: 系统找不到指定的文件。
(os error 2)`. All three executable-level cases pass after the fix. Supplying
`-BundleZip <0.3.0 player archive> -GameRoot <existing game directory>` additionally
tests a fresh extracted layout with an isolated user directory and real resource
junctions: `--check` generates its internal runtime.json without a pre-existing
configuration. This passed; it does not launch the game or establish a fix for
the screenshot. All 79 existing tests and formatting checks also passed.

Read-only local checks found no exact dialog text in the inspected local game,
plugin, unrestricted baseline or installed Paradox launcher PE files (ASCII and
UTF-16 searches; not proof of absence in compressed/runtime-constructed text or
other versions). The local production entry is still 0.2.3, distinct from the
0.3.0 distributed entry. The user's failing machine and entry path remain to be
confirmed. Portable preparation currently mirrors root DLL/TXT/JSON files only;
an external component requiring adjacent INI/CFG files is an unverified lead.

No game deployment, archive replacement or QQ resend was performed during this
investigation.
