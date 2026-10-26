//! Chinese text of the mod, from `resources/source.zh.json`.
//!
//! Text set at runtime (tooltip, settings labels) goes to EU4 Harmony as
//! UTF-8; the framework encodes it for the font plugin. The localisation file
//! `../localisation/rc_l_english.yml` is loaded by the game itself, so it is
//! generated here in the form the Chinese font plugin expects: plugin escape
//! bytes (matanki-saito/EU4dll `escape_tool.cpp`) carried as CP1252 characters
//! in UTF-8. After editing the source, run
//! `cargo test --release --lib localization::tests::regenerate -- --ignored`.
use serde::Deserialize;

const SOURCE: &str = include_str!("../resources/source.zh.json");

#[derive(Deserialize)]
pub struct Source {
    pub title: String,
    pub radius_prefix: String,
    pub tooltip_lines: Vec<String>,
    pub entries: Vec<Entry>,
}

#[derive(Deserialize)]
pub struct Entry {
    pub key: String,
    pub text: String,
}

pub fn source() -> Source {
    serde_json::from_str(SOURCE).expect("resources/source.zh.json is valid")
}

/// Tooltip of the toggle button: gold title, then one line per instruction.
pub fn tooltip(s: &Source) -> String {
    let mut text = format!("§Y{}§!", s.title);
    for line in &s.tooltip_lines {
        text.push('\n');
        text.push_str(line);
    }
    text
}

/// Bytes the plugin reserves; ideograph bytes that collide are shifted.
const FORBIDDEN: &[u8] = &[
    0xa4, 0xa3, 0xa7, 0x24, 0x5b, 0x00, 0x5c, 0x20, 0x0d, 0x0a, 0x22, 0x7b, 0x7d, 0x40, 0x80, 0x7e, 0x2f, 0x5f, 0xbd, 0x3b,
    0x5d, 0x3d, 0x23, 0x3f, 0x3a, 0x3c, 0x3e, 0x2a, 0x7c,
];

/// Plugin encoding of printable ASCII and CJK Unified Ideographs; anything else is refused.
fn encode(text: &str) -> Result<Vec<u8>, String> {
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
                if low_escape {
                    low = low.wrapping_add(0x0e);
                }
                if high_escape {
                    high = high.wrapping_sub(0x09);
                }
                bytes.extend_from_slice(&[0x10 + u8::from(low_escape) + 2 * u8::from(high_escape), low, high]);
            }
            _ => return Err(format!("unsupported character U+{cp:04X}")),
        }
    }
    Ok(bytes)
}

/// The Chinese mod's UTF-8 files carry escape bytes as CP1252 characters.
fn file_text(native: &[u8]) -> String {
    const C1: [u32; 32] = [
        0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f,
        0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178,
    ];
    native
        .iter()
        .map(|&b| char::from_u32(if (0x80..=0x9f).contains(&b) { C1[usize::from(b - 0x80)] } else { u32::from(b) }).unwrap())
        .collect()
}

/// Contents of `rc_l_english.yml`: UTF-8 with BOM and an English header.
pub fn localization_file() -> Result<Vec<u8>, String> {
    let mut out = b"\xef\xbb\xbfl_english:\r\n".to_vec();
    for entry in source().entries {
        if entry.text.contains(['"', '\\']) {
            return Err(format!("unsupported quoting in {}", entry.key));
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

    const SHIPPED: &[u8] = include_bytes!("../../localisation/rc_l_english.yml");

    #[test]
    fn encoder_matches_the_plugin_algorithm() {
        assert_eq!(encode("域区径强").unwrap(), [0x10, 0xdf, 0x57, 0x11, 0x48, 0x53, 0x12, 0x84, 0x56, 0x13, 0x48, 0x56]);
        assert!(encode("，").is_err());
    }

    #[test]
    fn file_encoding_matches_the_chinese_mod_sample() {
        // 2976470733/localisation/00_lanfang_l_english.yml, PROV4790.
        assert_eq!(
            file_text(&encode("\u{52c3}\u{826f}\u{5b89}").unwrap()).as_bytes(),
            [0x10, 0xc3, 0x83, 0x52, 0x10, 0x6f, 0xe2, 0x80, 0x9a, 0x12, 0xe2, 0x80, 0xb0, 0x52]
        );
    }

    #[test]
    fn shipped_localization_is_generated_from_the_source() {
        assert_eq!(localization_file().unwrap(), SHIPPED);
    }

    #[test]
    fn fragments_use_the_localized_keys() {
        let toggle = include_str!("../../eu4-harmony/ui/toggle.gui");
        let settings = include_str!("../../eu4-harmony/ui/settings.gui");
        assert!(toggle.contains("buttonText = \"RC_BUTTON\""));
        assert!(settings.contains("buttonText = \"RC_APPLY\"") && settings.contains("buttonText = \"RC_CANCEL\""));
    }

    #[test]
    fn tooltip_has_title_and_instructions() {
        let text = tooltip(&source());
        assert!(text.starts_with("§Y区域战斗§!\n"));
        for word in ["左键", "右键", "Shift", "Ctrl", "应用", "取消"] {
            assert!(text.contains(word), "{word}");
        }
    }

    #[test]
    #[ignore = "writes ../localisation/rc_l_english.yml"]
    fn regenerate() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../localisation/rc_l_english.yml");
        std::fs::write(path, localization_file().unwrap()).unwrap();
    }
}
