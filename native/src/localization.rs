//! Chinese font-plugin encoding, with distinct native and file representations.
//! Primary source: matanki-saito/EU4dll, Plugin64/escape_tool.cpp,
//! convertWideTextToEscapedText / convertEscapedTextToWideText.
//! Only printable ASCII and CJK Unified Ideographs U+4E00..U+9FFF are supported.
//! Other Unicode ranges need separate evidence before being enabled here.
use crate::{ui::UiLabels, Result};
use serde::Deserialize;

const SOURCE: &str = include_str!("../resources/localisation/source.zh.json");
const FORBIDDEN: &[u8] = &[
    0xa4, 0xa3, 0xa7, 0x24, 0x5b, 0x00, 0x5c, 0x20, 0x0d, 0x0a, 0x22, 0x7b, 0x7d, 0x40, 0x80, 0x7e,
    0x2f, 0x5f, 0xbd, 0x3b, 0x5d, 0x3d, 0x23, 0x3f, 0x3a, 0x3c, 0x3e, 0x2a, 0x7c,
];

/// Encode the deliberately limited alphabet needed by our Chinese UI labels.
pub fn encode(text: &str) -> Result<Vec<u8>> {
    let mut bytes = Vec::with_capacity(text.len());
    for ch in text.chars() {
        let cp = ch as u32;
        match cp {
            0x20..=0x7e => bytes.push(cp as u8),
            0x4e00..=0x9fff => {
                let mut low = cp as u8;
                let mut high = (cp >> 8) as u8;
                let low_escape = FORBIDDEN.contains(&low);
                let high_escape = FORBIDDEN.contains(&high);
                let escape = 0x10 + u8::from(low_escape) + 2 * u8::from(high_escape);
                if low_escape {
                    low = low.wrapping_add(0x0e);
                }
                if high_escape {
                    high = high.wrapping_sub(0x09);
                }
                bytes.extend_from_slice(&[escape, low, high]);
            }
            _ => return Err(format!("Unsupported UI character U+{cp:04X}")),
        }
    }
    Ok(bytes)
}

#[derive(Deserialize)]
struct Source {
    title: String,
    radius_prefix: String,
    tooltip_lines: Vec<String>,
    entries: Vec<Entry>,
}
#[derive(Deserialize)]
struct Entry {
    key: String,
    text: String,
}
fn source() -> Result<Source> {
    serde_json::from_str(SOURCE).map_err(|e| format!("Invalid Chinese label source: {e}"))
}

/// Native tooltip body uses actual line breaks; encode each supported text line
/// separately so arbitrary control characters remain rejected by encode().
pub fn tooltip() -> Result<(Vec<u8>, Vec<u8>)> {
    let source = source()?;
    // EU4 formatting marker (CP1252 section sign), not a font escape.
    let mut body = b"\xa7Y".to_vec();
    body.extend(encode(&source.title)?);
    body.extend_from_slice(b"\xa7!");
    for line in source.tooltip_lines {
        body.push(b'\n');
        body.extend(encode(&line)?);
    }
    if body.is_empty() || body.len() > 4096 {
        return Err("Tooltip body outside supported size".into());
    }
    // +32 is a delayed section, not a heading. Keep all help in the main body.
    Ok((Vec::new(), body))
}

/// Native text setter takes raw plugin-encoded bytes in a 15-byte SSO string.
pub fn labels() -> Result<UiLabels> {
    let source = source()?;
    let title = encode(&source.title)?;
    let radius_prefix = encode(&source.radius_prefix)?;
    if title.len() > 15 || radius_prefix.len() + "1000000".len() > 15 {
        return Err("Chinese UI label exceeds verified native short-string capacity".into());
    }
    Ok(UiLabels {
        title,
        radius_prefix,
    })
}

// The existing Chinese mod's UTF-8 files represent escape bytes as CP1252
// Unicode characters. Undefined CP1252 C1 slots remain their control scalars.
// Mapping agrees with upstream CP1252ToUCS2 and the enabled mod's byte samples.
fn file_text(native_bytes: &[u8]) -> String {
    const C1: [u32; 32] = [
        0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039,
        0x152, 0x8d, 0x17d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
        0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178,
    ];
    native_bytes
        .iter()
        .map(|&byte| {
            let scalar = if (0x80..=0x9f).contains(&byte) {
                C1[usize::from(byte - 0x80)]
            } else {
                u32::from(byte)
            };
            // All entries above are valid Unicode scalar values.
            char::from_u32(scalar).unwrap()
        })
        .collect()
}

/// UTF-8 distributable bytes with BOM and English localization header.
/// Values transport plugin bytes through CP1252 Unicode scalars, matching the
/// enabled Chinese mod. Raw native escape bytes fail the game's UTF-8 loader.
/// Keep source.zh.json for editing rather than editing the escaped text.
pub fn localization_bytes() -> Result<Vec<u8>> {
    let mut out = b"\xef\xbb\xbfl_english:\r\n".to_vec();
    let mut keys = std::collections::BTreeSet::new();
    for entry in source()?.entries {
        if entry.key.is_empty()
            || !entry
                .key
                .bytes()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
            || !keys.insert(entry.key.clone())
        {
            return Err(format!(
                "Invalid or duplicate localization key: {}",
                entry.key
            ));
        }
        // Values are single-line quoted scalars; source quotes/backslashes
        // would need separate escaping rather than changing plugin bytes.
        if entry.text.contains(['"', '\\']) {
            return Err(format!("Unsupported YAML quoting in {}", entry.key));
        }
        out.extend_from_slice(format!(" {}:0 \"", entry.key).as_bytes());
        out.extend_from_slice(file_text(&encode(&entry.text)?).as_bytes());
        out.extend_from_slice(b"\"\r\n");
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_algorithm_vectors_cover_all_four_prefixes() {
        // Unicode scalar values from the literal characters; expected bytes
        // are independently specified from the upstream high/low algorithm.
        assert_eq!(
            encode("域区径强").unwrap(),
            [0x10, 0xdf, 0x57, 0x11, 0x48, 0x53, 0x12, 0x84, 0x56, 0x13, 0x48, 0x56]
        );
        assert_eq!(
            encode("区域战斗").unwrap(),
            [0x11, 0x48, 0x53, 0x10, 0xdf, 0x57, 0x10, 0x18, 0x62, 0x10, 0x97, 0x65]
        );
    }

    #[test]
    fn chinese_ui_labels_fit_the_recovered_sso_capacity() {
        let labels = labels().unwrap();
        assert_eq!(labels.title.len(), 12);
        assert_eq!(
            labels.radius_prefix,
            [0x10, 0x4a, 0x53, 0x12, 0x84, 0x56, 0x20]
        );
        assert_eq!(labels.radius_prefix.len() + "1000000".len(), 14);
        assert!(!labels.title.contains(&0));
        assert!(!labels.radius_prefix.contains(&0));
    }

    #[test]
    fn unverified_unicode_and_controls_are_rejected() {
        for text in ["é", "Ω", "，", "😀", "\n", "\0", "\u{e000}", "\u{3400}"] {
            assert!(encode(text).is_err(), "unexpectedly accepted {text:?}");
        }
        assert_eq!(encode("Shift +5, Ctrl +10").unwrap(), b"Shift +5, Ctrl +10");
    }

    #[test]
    fn supported_cjk_roundtrips_through_upstream_decoder_arithmetic() {
        for cp in 0x4e00..=0x9fff {
            let ch = char::from_u32(cp).unwrap();
            let encoded = encode(&ch.to_string()).unwrap();
            let packed = u32::from(encoded[2]) * 256 + u32::from(encoded[1]);
            let decoded = match encoded[0] {
                0x10 => packed,
                0x11 => packed - 0x0e,
                0x12 => packed + 0x900,
                0x13 => packed + 0x8f2,
                _ => panic!("invalid escape"),
            };
            assert_eq!(decoded, cp);
            assert_ne!(encoded[1], 0);
            assert_ne!(encoded[2], 0);
        }
    }

    #[test]
    fn shipped_localization_is_exactly_generated_from_readable_source() {
        assert_eq!(
            localization_bytes().unwrap(),
            include_bytes!("../resources/localisation/rc_l_english.yml")
        );
    }

    #[test]
    fn file_encoding_matches_enabled_chinese_mod_sample() {
        // 2976470733/localisation/00_lanfang_l_english.yml, PROV4790.
        // Captured raw UTF-8 value bytes, independent of this implementation.
        assert_eq!(
            file_text(&encode("\u{52c3}\u{826f}\u{5b89}").unwrap()).as_bytes(),
            [0x10, 0xc3, 0x83, 0x52, 0x10, 0x6f, 0xe2, 0x80, 0x9a, 0x12, 0xe2, 0x80, 0xb0, 0x52]
        );
    }

    #[test]
    fn localization_file_is_valid_utf8_but_direct_labels_keep_native_bytes() {
        let bytes = localization_bytes().unwrap();
        let text = std::str::from_utf8(&bytes).unwrap();
        assert!(text.starts_with("\u{feff}l_english:\r\n"));
        assert!(text.contains(" RC_BUTTON:0 \"\u{11}HS\u{10}ßW\""));
        assert_eq!(source().unwrap().entries[0].text.chars().count(), 2);
        assert_eq!(source().unwrap().title, "区域战斗");
        // A real 0x97 remains native data for the direct text setter, whereas
        // the localization resource transports it as U+2014 (UTF-8 E2 80 94).
        assert_eq!(labels().unwrap().title[10], 0x97);
        assert!(text.contains('—'));
    }

    #[test]
    fn gui_uses_our_keys_and_separate_glow() {
        let gui = include_str!("../resources/interface/unitpanel_main.gui");
        for token in [
            "buttonText = \"RC_BUTTON\"",
            "buttonText = \"RC_APPLY\"",
            "buttonText = \"RC_CANCEL\"",
            "tooltipText = \"RC_TOOLTIP\"",
            "pdx_tooltip = \"RC_TOOLTIP\"",
            "name = \"regional_combat_button_glow\"",
        ] {
            assert_eq!(gui.matches(token).count(), 1, "{token}");
        }
        assert!(gui.contains("name =\"enable_force_march_button_glow\""));
    }

    #[test]
    fn in_game_button_static_tooltip_keeps_complete_chinese_controls() {
        let gui = include_str!("../resources/interface/unitpanel_main.gui");
        // Scope assertions to the RC button block, not another window/control.
        let rc = gui
            .split("name = \"regional_combat_button\"")
            .nth(1)
            .unwrap()
            .split("iconType =")
            .next()
            .unwrap();
        assert!(rc.contains("pdx_tooltip = \"RC_TOOLTIP\""));
        assert!(rc.contains("pdx_tooltip_delayed = \"\""));
        let tooltip = source()
            .unwrap()
            .entries
            .into_iter()
            .find(|entry| entry.key == "RC_TOOLTIP")
            .unwrap()
            .text;
        for instruction in ["区域战斗", "左键", "右键", "Shift", "Ctrl", "应用", "取消"]
        {
            assert!(tooltip.contains(instruction), "missing {instruction}");
        }
    }

    /// Run `cargo test --lib localization::tests::regenerate_resource -- --ignored`
    /// after editing source.zh.json, then run the ordinary tests again.
    #[test]
    #[ignore = "explicit resource generation"]
    fn regenerate_resource() {
        std::fs::write(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("resources/localisation/rc_l_english.yml"),
            localization_bytes().unwrap(),
        )
        .unwrap();
    }
}
