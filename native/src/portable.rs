//! Copy-to-game distribution. Paths are derived locally, never shipped as config.
use super::*;
use windows_sys::Win32::{
    System::Com::CoTaskMemFree,
    UI::Shell::{FOLDERID_Documents, SHGetKnownFolderPath},
};

pub(super) const BASE_NAME: &str = "regional-combat/bin/eu4.exe";

fn documents() -> Result<PathBuf> {
    let mut raw = ptr::null_mut();
    let status = unsafe { SHGetKnownFolderPath(&FOLDERID_Documents, 0, ptr::null_mut(), &mut raw) };
    if status < 0 || raw.is_null() {
        return Err(format!(
            "Cannot locate Windows Documents folder ({status:#x})"
        ));
    }
    let result = (|| {
        let mut len = 0;
        while len < 32768 && unsafe { *raw.add(len) } != 0 {
            len += 1;
        }
        if len == 32768 {
            return Err("Documents path exceeds bound".into());
        }
        Ok(PathBuf::from(OsString::from_wide(unsafe {
            std::slice::from_raw_parts(raw, len)
        })))
    })();
    unsafe {
        CoTaskMemFree(raw.cast());
    }
    result
}

fn user_override(root: &Path, bytes: &[u8]) -> Result<Option<PathBuf>> {
    if bytes.len() > 511 {
        return Err("userdir.txt exceeds supported length".into());
    }
    let text = std::str::from_utf8(bytes).map_err(|_| "userdir.txt must be UTF8")?;
    // Do not silently reinterpret malformed files differently from the engine.
    if text.starts_with('\u{feff}') || text.chars().any(|c| c.is_control() || c == '"') {
        return Err("userdir.txt contains unsupported BOM/control characters/quotes".into());
    }
    if text.is_empty() {
        return Ok(None);
    }
    let path = Path::new(text);
    Ok(Some(if path.is_absolute() {
        path.to_owned()
    } else {
        root.join(path)
    }))
}

pub(super) fn user_directory(root: &Path) -> Result<PathBuf> {
    let file = root.join("userdir.txt");
    let custom = if file.exists() {
        let (_, bytes) = locked_read(&file, 511)?;
        user_override(root, &bytes)?
    } else {
        None
    };
    let path = match custom {
        Some(path) => path,
        None => documents()?
            .join("Paradox Interactive")
            .join("Europa Universalis IV"),
    };
    fs::create_dir_all(&path).map_err(|e| format!("Prepare game user directory: {e}"))?;
    canonical_absolute(&path, "game user directory")
}

fn sync_bytes(target: &Path, bytes: &[u8]) -> Result<()> {
    let temporary = target.with_extension("rc-staging");
    for path in [target, temporary.as_path()] {
        if path
            .symlink_metadata()
            .is_ok_and(|m| m.file_type().is_symlink())
        {
            return Err("Unexpected link in private game files".into());
        }
    }
    if target.is_file() && locked_read(target, MAX_IMAGE)?.1 == bytes {
        return Ok(());
    }
    fs::write(&temporary, bytes).map_err(|e| e.to_string())?;
    let from = wide(temporary.as_os_str())?;
    let to = wide(target.as_os_str())?;
    if unsafe {
        windows_sys::Win32::Storage::FileSystem::MoveFileExW(from.as_ptr(), to.as_ptr(), 9)
    } == 0
    {
        return Err(winerror("Replace private runtime file"));
    }
    Ok(())
}
fn sync_file(source: &Path, target: &Path) -> Result<()> {
    let (_, bytes) = locked_read(source, MAX_IMAGE)?;
    sync_bytes(target, &bytes)
}
fn junction(source: &Path, target: &Path) -> Result<()> {
    use windows_sys::Win32::{Storage::FileSystem::*, System::IO::DeviceIoControl};
    let source = canonical_absolute(source, "game resource directory")?;
    if target.exists() {
        if target
            .symlink_metadata()
            .map_err(|e| e.to_string())?
            .file_type()
            .is_symlink()
            && same_path(
                &canonical_absolute(target, "existing resource link")?,
                &source,
            )
        {
            return Ok(());
        }
        return Err(format!(
            "Unexpected directory in private game layout: {}",
            target.display()
        ));
    }
    // MOUNT_POINT reparse buffer: 8-byte header, 8-byte name descriptors,
    // then substitute and display names, both UTF-16 with trailing NUL.
    let display = comparable(&source);
    if display.starts_with("\\\\") {
        return Err("Portable layout requires a local game drive".into());
    }
    let substitute: Vec<u16> = format!("\\??\\{display}").encode_utf16().collect();
    let print: Vec<u16> = display.encode_utf16().collect();
    let data_len = 8 + (substitute.len() + print.len() + 2) * 2;
    if data_len + 8 > 16384 {
        return Err("Resource junction path too long".into());
    }
    let mut data = Vec::with_capacity(data_len + 8);
    data.extend_from_slice(&0xa0000003u32.to_le_bytes());
    for value in [
        data_len as u16,
        0,
        0,
        (substitute.len() * 2) as u16,
        ((substitute.len() + 1) * 2) as u16,
        (print.len() * 2) as u16,
    ] {
        data.extend_from_slice(&value.to_le_bytes());
    }
    for value in substitute.into_iter().chain([0]).chain(print).chain([0]) {
        data.extend_from_slice(&value.to_le_bytes());
    }
    fs::create_dir(target).map_err(|e| e.to_string())?;
    let path = wide(target.as_os_str())?;
    let handle = Handle::new(
        unsafe {
            CreateFileW(
                path.as_ptr(),
                GENERIC_WRITE,
                0,
                ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                ptr::null_mut(),
            )
        },
        "Open junction directory",
    )?;
    let mut returned = 0;
    if unsafe {
        DeviceIoControl(
            handle.0,
            0x900a4,
            data.as_ptr().cast(),
            data.len() as u32,
            ptr::null_mut(),
            0,
            &mut returned,
            ptr::null_mut(),
        )
    } == 0
    {
        let error = winerror("Create game resource junction");
        drop(handle);
        let _ = fs::remove_dir(target); // Our newly created empty directory only.
        return Err(error);
    }
    if !same_path(&canonical_absolute(target, "resource junction")?, &source) {
        return Err("Resource junction target mismatch".into());
    }
    Ok(())
}

pub(super) fn prepare(root: &Path) -> Result<PathBuf> {
    let root = canonical_absolute(root, "game directory")?;
    for part in ["regional-combat", "regional-combat/bin"] {
        if root
            .join(part)
            .symlink_metadata()
            .map_err(|e| e.to_string())?
            .file_type()
            .is_symlink()
        {
            return Err("Private runtime directories must not be redirected".into());
        }
    }
    for name in ["common", "map", "interface", "localisation"] {
        if !root.join(name).is_dir() {
            return Err("请把压缩包内全部文件复制到 EU4 游戏目录，再启动游戏。".into());
        }
    }
    let game = canonical_absolute(&root.join(BASE_NAME), "bundled game")?;
    reject_existing(&game)?;
    let (_, base_bytes) = locked_read(&game, MAX_IMAGE)?;
    if format!("{:x}", Sha256::digest(&base_bytes)) != APPROVED_SHA256 {
        return Err("包内游戏底本不匹配，请重新解压完整安装包。".into());
    }
    let dll = canonical_absolute(
        &root.join("regional-combat/regional_combat_native.dll"),
        "enhancement DLL",
    )?;
    let (_, dll_bytes) = locked_read(&dll, MAX_IMAGE)?;
    Pe::parse(&dll_bytes, true)?.export(INITIALIZER)?;
    for (relative, expected) in [
        (
            "interface/unitpanel_main.gui",
            include_bytes!("../resources/interface/unitpanel_main.gui").as_slice(),
        ),
        (
            "interface/regional_combat.gfx",
            include_bytes!("../resources/interface/regional_combat.gfx").as_slice(),
        ),
        (
            "localisation/rc_l_english.yml",
            include_bytes!("../resources/localisation/rc_l_english.yml").as_slice(),
        ),
    ] {
        let (_, actual) = locked_read(&root.join(relative), 4 * 1024 * 1024)?;
        if actual != expected {
            return Err(format!("界面文件不匹配，请复制完整安装包：{relative}"));
        }
    }
    let user = user_directory(&root)?;
    let game_dir = game.parent().ok_or("Game directory missing")?;
    for entry in fs::read_dir(&root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().to_lowercase();
        if name.starts_with("regional-combat") || name == "userdir.txt" {
            continue;
        }
        if entry.path().is_dir() && !name.starts_with('.') {
            junction(&entry.path(), &game_dir.join(entry.file_name()))?;
        } else if entry.path().extension().is_some_and(|e| {
            // Existing root plugins can resolve their settings beside the
            // child EXE/DLL rather than against the inherited working directory.
            // Preserve those files verbatim, including their original encoding.
            ["dll", "txt", "json", "ini", "cfg"]
                .iter()
                .any(|x| e.eq_ignore_ascii_case(x))
        }) {
            sync_file(&entry.path(), &game_dir.join(entry.file_name()))?;
        }
    }
    let user_text = comparable(&user);
    sync_bytes(&game_dir.join("userdir.txt"), user_text.as_bytes())?;
    let identity = format!("{:x}", Sha256::digest(comparable(&game).as_bytes()));
    let runtime = user
        .join("regional-combat")
        .join("launcher-v3")
        .join(identity);
    fs::create_dir_all(&runtime).map_err(|e| format!("Prepare local runtime directory: {e}"))?;
    let config = Config {
        schema_version: 1,
        single_player: true,
        game_exe: game,
        dll_path: dll,
        user_dir: user,
        log_path: runtime.join("native.jsonl"),
        ready_path: runtime.join("ready.json"),
        game_args: vec![],
        game_dir: Some(root.clone()),
    };
    check_existing_ready(&config.ready_path, &config.game_exe)?;
    let path = runtime.join("runtime.json");
    if path.exists() {
        let (_, bytes) = locked_read(&path, MAX_CONFIG)?;
        let existing: Config = serde_json::from_slice(&bytes)
            .map_err(|_| "Invalid generated runtime record; refusing overwrite")?;
        if existing != config {
            return Err("Generated runtime record differs from detected installation".into());
        }
    } else {
        let bytes = serde_json::to_vec_pretty(&config).map_err(|e| e.to_string())?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|e| e.to_string())?;
        file.write_all(&bytes).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn custom_user_directory_preserves_absolute_and_resolves_relative() {
        let root = Path::new("D:/Games/EU4");
        assert_eq!(
            user_override(root, b"E:/EU4 saves").unwrap(),
            Some(PathBuf::from("E:/EU4 saves"))
        );
        assert_eq!(
            user_override(root, b"profile").unwrap(),
            Some(root.join("profile"))
        );
        assert_eq!(user_override(root, b"").unwrap(), None);
        for bad in [
            b"\xef\xbb\xbfC:/x".as_slice(),
            b"C:/x\n",
            b"\"C:/x\"",
            b"x\0y",
        ] {
            assert!(user_override(root, bad).is_err());
        }
    }
    #[test]
    fn resource_junction_reuses_only_matching_target() {
        let root = std::env::temp_dir().join(format!(
            "rc-junction-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(root.join("source")).unwrap();
        fs::create_dir(root.join("other")).unwrap();
        fs::write(root.join("source/probe"), b"original").unwrap();
        junction(&root.join("source"), &root.join("link")).unwrap();
        assert_eq!(fs::read(root.join("link/probe")).unwrap(), b"original");
        junction(&root.join("source"), &root.join("link")).unwrap();
        assert!(junction(&root.join("other"), &root.join("link")).is_err());
        fs::remove_dir(root.join("link")).unwrap();
        assert!(root.join("source/probe").is_file());
        fs::remove_file(root.join("source/probe")).unwrap();
        for dir in ["source", "other"] {
            fs::remove_dir(root.join(dir)).unwrap();
        }
        fs::remove_dir(root).unwrap();
    }
    #[test]
    fn windows_documents_uses_the_known_folder_api() {
        assert!(documents().unwrap().is_absolute());
    }
}
