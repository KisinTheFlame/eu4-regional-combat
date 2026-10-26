//! Native Windows launcher. Injection is restricted to the Child created here.
//! No attach-by-PID mode, game termination, DLL unload, scripts or runtime host.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    ffi::{c_void, OsStr, OsString},
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    mem::{size_of, zeroed},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::OpenOptionsExt,
        io::AsRawHandle,
    },
    path::{Path, PathBuf},
    process::{Child, Command},
    ptr, thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use windows_sys::Win32::{
    Foundation::*,
    System::{
        Diagnostics::{Debug::WriteProcessMemory, ToolHelp::*},
        LibraryLoader::*,
        Memory::*,
        Threading::*,
    },
    UI::WindowsAndMessaging::*,
};
type Result<T> = std::result::Result<T, String>;
const APPROVED_SHA256: &str = "97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e";
const INITIALIZER: &[u8] = b"RegionalCombatInitialize";
const MAX_CONFIG: usize = 64 * 1024;
const MAX_IMAGE: usize = 512 * 1024 * 1024;
#[path = "portable.rs"]
mod portable;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Config {
    schema_version: u32,
    single_player: bool,
    game_exe: PathBuf,
    dll_path: PathBuf,
    user_dir: PathBuf,
    log_path: PathBuf,
    ready_path: PathBuf,
    #[serde(default)]
    game_args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    game_dir: Option<PathBuf>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadyRecord {
    schema_version: u32,
    ready: bool,
    pid: u32,
    runtime: String,
    game_sha256: String,
    python: bool,
    frida: bool,
    single_player_assertion: bool,
}
fn reusable_ready(bytes: &[u8], same_running_game: impl FnOnce(u32) -> Result<bool>) -> Result<()> {
    if bytes.len() > MAX_CONFIG {
        return Err("Existing ready file exceeds readiness bound; refusing overwrite".into());
    }
    let ready: ReadyRecord = serde_json::from_slice(bytes).map_err(|e| {
        format!(
            "Existing ready_path is not a valid product readiness file; refusing overwrite: {e}"
        )
    })?;
    if ready.schema_version != 1
        || !ready.ready
        || ready.pid == 0
        || ready.runtime != "native-rust"
        || ready.game_sha256 != APPROVED_SHA256
        || ready.python
        || ready.frida
        || !ready.single_player_assertion
    {
        return Err(
            "Existing ready_path does not identify this native product; refusing overwrite".into(),
        );
    }
    if same_running_game(ready.pid)? {
        return Err(format!("Existing readiness belongs to this game still running (PID {}); launcher will not attach",ready.pid));
    }
    Ok(())
}
struct Validated {
    config_path: PathBuf,
    config: Config,
    initializer_rva: u32,
    dll_image_size: u32,
    // Share-read handles prevent replacing the validated bytes before child load.
    _files: Vec<File>,
}
fn winerror(action: &str) -> String {
    format!("{action}: Windows error {}", unsafe { GetLastError() })
}
struct Handle(HANDLE);
impl Handle {
    fn new(raw: HANDLE, action: &str) -> Result<Self> {
        if raw.is_null() || raw == INVALID_HANDLE_VALUE {
            Err(winerror(action))
        } else {
            Ok(Self(raw))
        }
    }
}
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}
fn wide(value: &OsStr) -> Result<Vec<u16>> {
    let mut out: Vec<_> = value.encode_wide().collect();
    if out.contains(&0) || out.len() > 32766 {
        return Err("Invalid Windows path/string length or embedded NUL".into());
    }
    out.push(0);
    Ok(out)
}
fn from_wide(value: &[u16]) -> PathBuf {
    PathBuf::from(OsString::from_wide(
        &value[..value.iter().position(|v| *v == 0).unwrap_or(value.len())],
    ))
}
fn canonical_absolute(path: &Path, label: &str) -> Result<PathBuf> {
    if !path.is_absolute() {
        return Err(format!("{label} must be absolute"));
    }
    wide(path.as_os_str())?;
    fs::canonicalize(path).map_err(|e| format!("{label}: {e}"))
}
fn comparable(path: &Path) -> String {
    let value = path.to_string_lossy().replace('/', "\\").to_lowercase();
    if let Some(unc) = value.strip_prefix("\\\\?\\unc\\") {
        format!("\\\\{unc}")
    } else {
        value.strip_prefix("\\\\?\\").unwrap_or(&value).to_owned()
    }
}
fn same_path(a: &Path, b: &Path) -> bool {
    comparable(a) == comparable(b)
}
fn output_path(path: &Path, label: &str) -> Result<PathBuf> {
    if !path.is_absolute() {
        return Err(format!("{label} must be absolute"));
    }
    wide(path.as_os_str())?;
    let name = path
        .file_name()
        .ok_or_else(|| format!("{label} requires a filename"))?;
    let parent = canonical_absolute(path.parent().ok_or("Missing output parent")?, label)?;
    if !parent.is_dir() {
        return Err(format!("{label} parent is not a directory"));
    }
    let result = parent.join(name);
    if result.exists() && !result.is_file() {
        return Err(format!("{label} is not a regular file"));
    }
    if result.exists() {
        canonical_absolute(&result, label)
    } else {
        Ok(result)
    }
}
fn locked_read(path: &Path, maximum: usize) -> Result<(File, Vec<u8>)> {
    let mut file = OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(path)
        .map_err(|e| format!("Read {}: {e}", path.display()))?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    if !metadata.is_file() || metadata.len() > maximum as u64 {
        return Err(format!("Invalid file type/size: {}", path.display()));
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() > maximum {
        return Err("File grew beyond validated bound".into());
    }
    Ok((file, bytes))
}

/// Minimal bounded PE32+ parser: never loads untrusted DLL code in the launcher.
struct Pe<'a> {
    data: &'a [u8],
    optional: usize,
    sections: usize,
    count: usize,
    image_size: u32,
    headers_size: u32,
    dll: bool,
}
fn u16_at(data: &[u8], offset: usize) -> Result<u16> {
    Ok(u16::from_le_bytes(
        data.get(offset..offset.checked_add(2).ok_or("PE offset overflow")?)
            .ok_or("Truncated PE")?
            .try_into()
            .unwrap(),
    ))
}
fn u32_at(data: &[u8], offset: usize) -> Result<u32> {
    Ok(u32::from_le_bytes(
        data.get(offset..offset.checked_add(4).ok_or("PE offset overflow")?)
            .ok_or("Truncated PE")?
            .try_into()
            .unwrap(),
    ))
}
impl<'a> Pe<'a> {
    fn parse(data: &'a [u8], dll: bool) -> Result<Self> {
        if data.get(..2) != Some(b"MZ") {
            return Err("Missing DOS PE signature".into());
        }
        let nt = u32_at(data, 0x3c)? as usize;
        if nt > 1_048_576 || data.get(nt..nt + 4) != Some(b"PE\0\0") {
            return Err("Invalid PE signature/offset".into());
        }
        if u16_at(data, nt + 4)? != 0x8664 {
            return Err("Image is not AMD64".into());
        }
        let count = u16_at(data, nt + 6)? as usize;
        let optional_size = u16_at(data, nt + 20)? as usize;
        let characteristics = u16_at(data, nt + 22)?;
        let optional = nt + 24;
        if count == 0 || count > 96 || optional_size < 120 || u16_at(data, optional)? != 0x20b {
            return Err("Invalid PE32+ header/sections".into());
        }
        if (characteristics & 0x2000 != 0) != dll {
            return Err("PE image DLL/executable kind mismatch".into());
        }
        let image_size = u32_at(data, optional + 56)?;
        let headers_size = u32_at(data, optional + 60)?;
        let sections = optional + optional_size;
        if image_size == 0
            || image_size as usize > MAX_IMAGE
            || headers_size == 0
            || headers_size as usize > data.len()
            || sections + count * 40 > data.len()
        {
            return Err("Invalid PE image bounds".into());
        }
        Ok(Self {
            data,
            optional,
            sections,
            count,
            image_size,
            headers_size,
            dll,
        })
    }
    fn offset(&self, rva: u32, len: usize) -> Result<usize> {
        let offset = if rva < self.headers_size {
            if (rva as usize)
                .checked_add(len)
                .is_none_or(|end| end > self.headers_size as usize)
            {
                return Err("PE header span overflow".into());
            }
            rva as usize
        } else {
            let mut found = None;
            for i in 0..self.count {
                let s = self.sections + i * 40;
                let virtual_size = u32_at(self.data, s + 8)?;
                let address = u32_at(self.data, s + 12)?;
                let raw_size = u32_at(self.data, s + 16)?;
                let raw = u32_at(self.data, s + 20)?;
                if rva >= address && (rva - address) < virtual_size.max(raw_size) {
                    let delta = (rva - address) as usize;
                    if delta
                        .checked_add(len)
                        .is_none_or(|end| end > raw_size as usize)
                        || found.is_some()
                    {
                        return Err("Unbacked/ambiguous PE RVA".into());
                    }
                    found = Some(
                        (raw as usize)
                            .checked_add(delta)
                            .ok_or("PE raw offset overflow")?,
                    );
                }
            }
            found.ok_or("PE RVA outside sections")?
        };
        if offset
            .checked_add(len)
            .is_none_or(|end| end > self.data.len())
        {
            return Err("PE data span outside file".into());
        }
        Ok(offset)
    }
    fn word(&self, rva: u32) -> Result<u32> {
        u32_at(self.data, self.offset(rva, 4)?)
    }
    fn name(&self, rva: u32) -> Result<Vec<u8>> {
        let mut bytes = Vec::new();
        for i in 0..256 {
            let at = rva.checked_add(i).ok_or("Export name overflow")?;
            let byte = self.data[self.offset(at, 1)?];
            if byte == 0 {
                return Ok(bytes);
            }
            bytes.push(byte);
        }
        Err("Export name exceeds bound".into())
    }
    fn export(&self, name: &[u8]) -> Result<u32> {
        if !self.dll || u32_at(self.data, self.optional + 108)? == 0 {
            return Err("DLL has no export directory".into());
        }
        let dir = u32_at(self.data, self.optional + 112)?;
        let length = u32_at(self.data, self.optional + 116)?;
        if dir == 0 || length < 40 {
            return Err("Missing export directory".into());
        }
        let d = self.offset(dir, 40)?;
        let functions = u32_at(self.data, d + 20)?;
        let names = u32_at(self.data, d + 24)?;
        if functions == 0 || functions > 1_000_000 || names > 1_000_000 {
            return Err("Export count bound".into());
        }
        let functions_rva = u32_at(self.data, d + 28)?;
        let names_rva = u32_at(self.data, d + 32)?;
        let ordinals_rva = u32_at(self.data, d + 36)?;
        let mut found = None;
        for i in 0..names {
            let name_rva = self.word(
                names_rva
                    .checked_add(i * 4)
                    .ok_or("Export table overflow")?,
            )?;
            if self.name(name_rva)? != name {
                continue;
            }
            if found.is_some() {
                return Err("Duplicate initializer export".into());
            }
            let ordinal = u16_at(
                self.data,
                self.offset(
                    ordinals_rva.checked_add(i * 2).ok_or("Ordinal overflow")?,
                    2,
                )?,
            )? as u32;
            if ordinal >= functions {
                return Err("Export ordinal outside function table".into());
            }
            let rva = self.word(
                functions_rva
                    .checked_add(ordinal * 4)
                    .ok_or("Function table overflow")?,
            )?;
            if rva == 0
                || rva >= self.image_size
                || (rva >= dir && (rva as u64) < dir as u64 + length as u64)
            {
                return Err("Initializer is invalid or forwarded".into());
            }
            let mut executable = false;
            for s in (0..self.count).map(|i| self.sections + i * 40) {
                let address = u32_at(self.data, s + 12)?;
                let size = u32_at(self.data, s + 8)?.max(u32_at(self.data, s + 16)?);
                if rva >= address
                    && rva - address < size
                    && u32_at(self.data, s + 36)? & 0x20000000 != 0
                {
                    executable = true;
                }
            }
            if !executable {
                return Err("Initializer export is not executable".into());
            }
            self.offset(rva, 1)?;
            found = Some(rva);
        }
        found.ok_or_else(|| "RegionalCombatInitialize export missing".into())
    }
}
fn validate(config_path: &Path) -> Result<Validated> {
    let config_path = canonical_absolute(config_path, "config")?;
    let encoded = config_path
        .to_str()
        .ok_or("Config path cannot be represented as UTF8")?;
    if encoded.len() + 1 > MAX_CONFIG || encoded.as_bytes().contains(&0) {
        return Err("Config path exceeds64KiB/containsNUL".into());
    }
    let (config_file, bytes) = locked_read(&config_path, MAX_CONFIG)?;
    let mut config: Config =
        serde_json::from_slice(&bytes).map_err(|e| format!("Invalid launcher config: {e}"))?;
    if config.schema_version != 1 || !config.single_player {
        return Err("schema_version=1 and explicit single_player=true are required".into());
    }
    if config.game_args.len() > 64
        || config
            .game_args
            .iter()
            .any(|s| s.contains('\0') || s.len() > 32767)
    {
        return Err("Invalid game argument count/string".into());
    }
    config.game_exe = canonical_absolute(&config.game_exe, "game_exe")?;
    config.dll_path = canonical_absolute(&config.dll_path, "dll_path")?;
    config.user_dir = canonical_absolute(&config.user_dir, "user_dir")?;
    if !config.user_dir.is_dir() {
        return Err("user_dir is not a directory".into());
    }
    if !config
        .game_exe
        .file_name()
        .is_some_and(|v| v.to_string_lossy().eq_ignore_ascii_case("eu4.exe"))
    {
        return Err("game_exe must name eu4.exe".into());
    }
    if let Some(dir) = &mut config.game_dir {
        *dir = canonical_absolute(dir, "game_dir")?;
    }
    config.log_path = output_path(&config.log_path, "log_path")?;
    config.ready_path = output_path(&config.ready_path, "ready_path")?;
    if same_path(&config.log_path, &config.ready_path)
        || [&config.game_exe, &config.dll_path, &config_path]
            .iter()
            .any(|p| same_path(p, &config.log_path) || same_path(p, &config.ready_path))
    {
        return Err("Output paths collide with input or each other".into());
    }
    let (game_file, game_bytes) = locked_read(&config.game_exe, MAX_IMAGE)?;
    let digest = format!("{:x}", Sha256::digest(&game_bytes));
    if digest != APPROVED_SHA256 {
        return Err(format!("Unsupported game SHA256: {digest}"));
    }
    Pe::parse(&game_bytes, false)?;
    let (dll_file, dll_bytes) = locked_read(&config.dll_path, MAX_IMAGE)?;
    let pe = Pe::parse(&dll_bytes, true)?;
    let initializer_rva = pe.export(INITIALIZER)?;
    let dll_image_size = pe.image_size;
    let userdir_file = config
        .game_exe
        .parent()
        .ok_or("Game has no parent directory")?
        .join("userdir.txt");
    if same_path(&config.log_path, &userdir_file) || same_path(&config.ready_path, &userdir_file) {
        return Err("Output paths collide with userdir.txt".into());
    }
    let (userdir_handle, userdir_bytes) = locked_read(&userdir_file, 511)?;
    let userdir = std::str::from_utf8(&userdir_bytes).map_err(|_| "userdir.txt must be UTF8")?;
    if userdir.is_empty()
        || userdir.starts_with('\u{feff}')
        || userdir
            .chars()
            .any(|c| matches!(c, '\0' | '\r' | '\n' | '\t' | '"'))
    {
        return Err("userdir.txt must have no BOM/NUL/quotes/newline/tab".into());
    }
    let actual = canonical_absolute(Path::new(userdir), "userdir.txt path")?;
    if !same_path(&actual, &config.user_dir) {
        return Err("userdir.txt does not match configured user_dir".into());
    }

    Ok(Validated {
        config_path,
        config,
        initializer_rva,
        dll_image_size,
        _files: vec![config_file, game_file, dll_file, userdir_handle],
    })
}

fn snapshot(flags: u32, pid: u32) -> Result<Handle> {
    for _ in 0..16 {
        let raw = unsafe { CreateToolhelp32Snapshot(flags, pid) };
        if raw != INVALID_HANDLE_VALUE {
            return Handle::new(raw, "Toolhelp snapshot");
        }
        if unsafe { GetLastError() } != ERROR_BAD_LENGTH {
            return Err(winerror("Toolhelp snapshot"));
        }
        thread::sleep(Duration::from_millis(20));
    }
    Err("Module snapshot remained unstable".into())
}
#[derive(Debug)]
struct Module {
    base: usize,
    size: u32,
    path: PathBuf,
}
fn modules(pid: u32) -> Result<Vec<Module>> {
    let h = snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid)?;
    let mut entry: MODULEENTRY32W = unsafe { zeroed() };
    entry.dwSize = size_of::<MODULEENTRY32W>() as u32;
    if unsafe { Module32FirstW(h.0, &mut entry) } == 0 {
        return Err(winerror("Module32FirstW"));
    }
    let mut out = Vec::new();
    loop {
        if out.len() >= 8192 {
            return Err("Remote module count bound".into());
        }
        out.push(Module {
            base: entry.modBaseAddr as usize,
            size: entry.modBaseSize,
            path: from_wide(&entry.szExePath),
        });
        if unsafe { Module32NextW(h.0, &mut entry) } == 0 {
            let error = unsafe { GetLastError() };
            if error != ERROR_NO_MORE_FILES {
                return Err(format!("Module32NextW: {error}"));
            }
            break;
        }
    }
    Ok(out)
}
fn process_path(process: HANDLE) -> Result<PathBuf> {
    let mut buffer = vec![0u16; 32768];
    let mut length = buffer.len() as u32;
    if unsafe { QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut length) } == 0 {
        return Err(winerror("QueryFullProcessImageNameW"));
    }
    if length == 0 || length as usize >= buffer.len() {
        return Err("Process image path length invalid".into());
    }
    Ok(PathBuf::from(OsString::from_wide(
        &buffer[..length as usize],
    )))
}
fn reject_existing(game: &Path) -> Result<()> {
    let h = snapshot(TH32CS_SNAPPROCESS, 0)?;
    let mut entry: PROCESSENTRY32W = unsafe { zeroed() };
    entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
    if unsafe { Process32FirstW(h.0, &mut entry) } == 0 {
        return Err(winerror("Process32FirstW"));
    }
    loop {
        if from_wide(&entry.szExeFile).file_name().is_some_and(|n| {
            game.file_name().is_some_and(|g| {
                n.to_string_lossy()
                    .eq_ignore_ascii_case(&g.to_string_lossy())
            })
        }) {
            let process = Handle::new(
                unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, entry.th32ProcessID) },
                "Cannot verify existing EU4 instance",
            )?;
            let path = process_path(process.0)?;
            if same_path(&canonical_absolute(&path, "existing process")?, game) {
                return Err(format!(
                    "This game path is already running (PID {}); launcher will not attach",
                    entry.th32ProcessID
                ));
            }
        }
        if unsafe { Process32NextW(h.0, &mut entry) } == 0 {
            let error = unsafe { GetLastError() };
            if error != ERROR_NO_MORE_FILES {
                return Err(format!("Process32NextW: {error}"));
            }
            break;
        }
    }
    Ok(())
}
fn same_running_game(pid: u32, game: &Path) -> Result<bool> {
    let raw = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        )
    };
    if raw.is_null() {
        let error = unsafe { GetLastError() };
        if error == ERROR_INVALID_PARAMETER {
            return Ok(false);
        }
        return Err(format!(
            "Cannot verify previous ready PID {pid} (Windows error {error}); refusing overwrite"
        ));
    }
    let process = Handle::new(raw, "Previous readiness process")?;
    match unsafe { WaitForSingleObject(process.0, 0) } {
        WAIT_OBJECT_0 => return Ok(false),
        WAIT_TIMEOUT => {}
        _ => return Err(winerror("Previous readiness process state")),
    }
    let path = match process_path(process.0) {
        Ok(path) => path,
        Err(error) => {
            if unsafe { WaitForSingleObject(process.0, 0) } == WAIT_OBJECT_0 {
                return Ok(false);
            }
            return Err(error);
        }
    };
    Ok(same_path(
        &canonical_absolute(&path, "previous readiness process")?,
        game,
    ))
}
fn check_existing_ready(path: &Path, game: &Path) -> Result<()> {
    if !path.exists() {
        return Ok(());
    }
    let (_file, bytes) = locked_read(path, MAX_CONFIG)?;
    reusable_ready(&bytes, |pid| same_running_game(pid, game))
}
fn launch_lock(game: &Path) -> Result<Handle> {
    let digest = format!("{:x}", Sha256::digest(comparable(game).as_bytes()));
    let name = wide(OsStr::new(&format!(
        "Local\\RegionalCombatLauncher-{digest}"
    )))?;
    let raw = unsafe { CreateMutexW(ptr::null(), 0, name.as_ptr()) };
    let error = unsafe { GetLastError() };
    let handle = Handle::new(raw, "CreateMutexW")?;
    if error == ERROR_ALREADY_EXISTS {
        return Err("Another launcher for this game path is active".into());
    }
    Ok(handle)
}
fn x64(process: HANDLE) -> Result<()> {
    let (mut machine, mut native) = (0, 0);
    if unsafe { IsWow64Process2(process, &mut machine, &mut native) } == 0 {
        return Err(winerror("IsWow64Process2"));
    }
    if machine != 0 || native != 0x8664 || size_of::<usize>() != 8 {
        return Err("Launcher and game must both be native AMD64".into());
    }
    Ok(())
}
fn load_library_remote_address(pid: u32) -> Result<usize> {
    let kernel = unsafe { GetModuleHandleW(wide(OsStr::new("kernel32.dll"))?.as_ptr()) };
    if kernel.is_null() {
        return Err(winerror("GetModuleHandleW kernel32"));
    }
    let address = unsafe { GetProcAddress(kernel, b"LoadLibraryW\0".as_ptr()) }
        .ok_or_else(|| winerror("GetProcAddress LoadLibraryW"))? as *const ()
        as usize;
    // A forwarded export commonly belongs to KernelBase. Resolve its actual
    // owner, then rebase its RVA onto that module in the child; never reuse ASLR.
    let mut owner = ptr::null_mut();
    if unsafe {
        GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            address as *const u16,
            &mut owner,
        )
    } == 0
    {
        return Err(winerror("GetModuleHandleExW owner"));
    }
    let mut buffer = vec![0u16; 32768];
    let count = unsafe { GetModuleFileNameW(owner, buffer.as_mut_ptr(), buffer.len() as u32) };
    if count == 0 || count as usize >= buffer.len() {
        return Err(winerror("GetModuleFileNameW owner"));
    }
    let path = PathBuf::from(OsString::from_wide(&buffer[..count as usize]));
    let path = canonical_absolute(&path, "LoadLibrary owner")?;
    let rva = address
        .checked_sub(owner as usize)
        .ok_or("LoadLibrary owner RVA underflow")?;
    let remote = modules(pid)?
        .into_iter()
        .find(|m| same_path(&m.path, &path))
        .ok_or("LoadLibrary owner module not loaded in child")?;
    if rva >= remote.size as usize {
        return Err("LoadLibrary RVA outside remote owner".into());
    }
    remote
        .base
        .checked_add(rva)
        .ok_or_else(|| "Remote address overflow".into())
}
struct Remote<'a> {
    process: &'a Handle,
    address: *mut c_void,
    in_use: bool,
}
impl<'a> Remote<'a> {
    fn copy(process: &'a Handle, bytes: &[u8]) -> Result<Self> {
        if bytes.is_empty() || bytes.len() > MAX_CONFIG {
            return Err("Remote argument size bound".into());
        }
        let address = unsafe {
            VirtualAllocEx(
                process.0,
                ptr::null(),
                bytes.len(),
                MEM_COMMIT | MEM_RESERVE,
                PAGE_READWRITE,
            )
        };
        if address.is_null() {
            return Err(winerror("VirtualAllocEx"));
        }
        let result = Self {
            process,
            address,
            in_use: false,
        };
        let mut written = 0;
        if unsafe {
            WriteProcessMemory(
                process.0,
                address,
                bytes.as_ptr().cast(),
                bytes.len(),
                &mut written,
            )
        } == 0
            || written != bytes.len()
        {
            return Err(winerror("WriteProcessMemory argument"));
        }
        Ok(result)
    }
}
impl Drop for Remote<'_> {
    fn drop(&mut self) {
        if !self.in_use {
            unsafe {
                VirtualFreeEx(self.process.0, self.address, 0, MEM_RELEASE);
            }
        }
        // On timeout/wait failure the thread may still dereference this pointer.
        // Keep that small allocation until process exit; never free optimistically.
    }
}
fn remote_call(process: &Handle, address: usize, argument: &mut Remote<'_>) -> Result<u32> {
    if address == 0 {
        return Err("Zero remote entrypoint".into());
    }
    let start: LPTHREAD_START_ROUTINE = Some(unsafe {
        std::mem::transmute::<usize, unsafe extern "system" fn(*mut c_void) -> u32>(address)
    });
    let thread = Handle::new(
        unsafe {
            CreateRemoteThread(
                process.0,
                ptr::null(),
                0,
                start,
                argument.address,
                0,
                ptr::null_mut(),
            )
        },
        "CreateRemoteThread",
    )?;
    argument.in_use = true;
    let waited = unsafe { WaitForSingleObject(thread.0, 30_000) };
    if waited != WAIT_OBJECT_0 {
        return Err(if waited == WAIT_TIMEOUT {
            "Remote initialization timed out; argument allocation retained and game left running"
                .into()
        } else {
            winerror("WaitForSingleObject; argument allocation retained")
        });
    }
    argument.in_use = false;
    let mut code = 0;
    if unsafe { GetExitCodeThread(thread.0, &mut code) } == 0 {
        return Err(winerror("GetExitCodeThread"));
    }
    Ok(code)
}
fn wait_bootstrap(child: &mut Child) -> Result<()> {
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            return Err(format!("Owned game exited during bootstrap: {status}"));
        }
        thread::sleep(Duration::from_millis(100));
    }
    Ok(())
}
fn report(config: &Config, event: &str, details: Value) -> Result<()> {
    let record = json!({"time_ms":SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis(),"event":event,"details":details});
    let mut line = serde_json::to_vec(&record).map_err(|e| e.to_string())?;
    line.push(b'\n');
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(&config.log_path)
        .and_then(|mut f| f.write_all(&line))
        .map_err(|e| format!("Write launcher log: {e}"))
}
fn launch(verified: &Validated, game_args: &[OsString]) -> Result<Value> {
    let c = &verified.config;
    reject_existing(&c.game_exe)?;
    // Reuse only a proven product record from a finished/different process.
    // No deletion: the initialized DLL overwrites it after successful startup.
    check_existing_ready(&c.ready_path, &c.game_exe)?;
    x64(unsafe { GetCurrentProcess() })?;
    report(
        c,
        "launcher-validated",
        json!({"game_exe":c.game_exe,"sha256":APPROVED_SHA256}),
    )?;
    let mut child = Command::new(&c.game_exe)
        .args(&c.game_args)
        .args(game_args)
        .current_dir(
            c.game_dir
                .as_deref()
                .unwrap_or(c.game_exe.parent().ok_or("No game directory")?),
        )
        .spawn()
        .map_err(|e| format!("Start game: {e}"))?;
    let pid = child.id();
    let attempt = (|| {
        report(c, "launcher-game-started", json!({"pid":pid}))?;
        wait_bootstrap(&mut child)?;
        let rights = PROCESS_CREATE_THREAD
            | PROCESS_QUERY_INFORMATION
            | PROCESS_VM_OPERATION
            | PROCESS_VM_WRITE
            | PROCESS_VM_READ
            | PROCESS_SYNCHRONIZE;
        // Duplicate the exact Child process object, never reopen an injection
        // target by PID (which might be recycled after an unexpected exit).
        let mut child_handle = ptr::null_mut();
        if unsafe {
            DuplicateHandle(
                GetCurrentProcess(),
                child.as_raw_handle() as HANDLE,
                GetCurrentProcess(),
                &mut child_handle,
                rights,
                0,
                0,
            )
        } == 0
        {
            return Err(winerror("Duplicate owned child handle"));
        }
        let process = Handle::new(child_handle, "Owned child handle")?;
        if !same_path(
            &canonical_absolute(&process_path(process.0)?, "child image")?,
            &c.game_exe,
        ) {
            return Err("Owned child image path changed".into());
        }
        x64(process.0)?;
        if child.try_wait().map_err(|e| e.to_string())?.is_some() {
            return Err("Owned child exited before injection".into());
        }
        let load = load_library_remote_address(pid)?;
        let dll_wide = wide(c.dll_path.as_os_str())?;
        let dll_bytes: Vec<_> = dll_wide.iter().flat_map(|v| v.to_le_bytes()).collect();
        let mut dll_arg = Remote::copy(&process, &dll_bytes)?;
        let load_exit = remote_call(&process, load, &mut dll_arg)?;
        drop(dll_arg);
        let remote = modules(pid)?
            .into_iter()
            .find(|m| same_path(&m.path, &c.dll_path))
            .ok_or_else(|| {
                format!("Requested DLL not present after LoadLibraryW; thread exit={load_exit}")
            })?;
        if remote.size != verified.dll_image_size || verified.initializer_rva >= remote.size {
            return Err("Remote DLL image size/export mismatch".into());
        }
        let initialize = remote
            .base
            .checked_add(verified.initializer_rva as usize)
            .ok_or("Initializer address overflow")?;
        // Recheck after bootstrap/loading rather than overwrite bytes observed
        // only before the ten-second startup window.
        check_existing_ready(&c.ready_path, &c.game_exe)?;
        let mut path = verified
            .config_path
            .to_str()
            .ok_or("UTF8 config path required")?
            .as_bytes()
            .to_vec();
        path.push(0);
        let mut config_arg = Remote::copy(&process, &path)?;
        let initialized = remote_call(&process, initialize, &mut config_arg)?;
        drop(config_arg);
        if initialized != 0 {
            return Err(format!(
                "RegionalCombatInitialize rejected configuration ({initialized}); inspect {}",
                c.log_path.display()
            ));
        }
        report(
            c,
            "launcher-initialized",
            json!({"pid":pid,"dll":c.dll_path,"ready_path":c.ready_path}),
        )?;
        Ok(
            json!({"ok":true,"initialized":true,"pid":pid,"log_path":c.log_path,"ready_path":c.ready_path}),
        )
    })();
    if let Err(ref error) = attempt {
        let _ = report(
            c,
            "launcher-failed",
            json!({"pid":pid,"error":error,"game_left_running":true}),
        );
    }
    // Dropping std::process::Child closes handles; it never kills the game.
    attempt
}
struct Arguments {
    config: Option<PathBuf>,
    check: bool,
    game_args: Vec<OsString>,
}
fn parse_args(args: &[OsString]) -> Result<Arguments> {
    if args.len() > 64 {
        return Err("Too many launcher arguments".into());
    }
    let mut config = None;
    let mut check = false;
    let mut game_args = Vec::new();
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--check" {
            if check {
                return Err("Duplicate --check".into());
            }
            check = true;
        } else if args[i] == "--config" {
            if config.is_some() || i + 1 >= args.len() {
                return Err("--config requires one absolute JSON path".into());
            }
            i += 1;
            config = Some(PathBuf::from(&args[i]));
        } else {
            let text = args[i].to_str().ok_or("Non-Unicode game argument")?;
            let (name, inline) = text
                .split_once('=')
                .map_or((text, None), |(n, v)| (n, Some(v)));
            match name {
                "--pdx-launcher-session-token" | "--paradox-account-userid" => {
                    // Forward the launcher's transient identity fields only to
                    // our child, never to a file, log, error, or DLL config.
                    let value = if let Some(value) = inline { value } else {
                        game_args.push(args[i].clone());
                        i += 1;
                        args.get(i).and_then(|v| v.to_str()).ok_or("Missing Paradox argument value")?
                    };
                    if value.len() > 8192 || value.chars().any(char::is_control) || value.starts_with('-') {
                        return Err("Invalid Paradox argument value".into());
                    }
                    game_args.push(args[i].clone());
                }
                "-enabletelemetry" | "-gdpr-compliant" if inline.is_none() => game_args.push(args[i].clone()),
                _ => return Err("Unsupported launcher argument; use --check, --config, or supported Paradox launch options".into()),
            }
        }
        i += 1;
    }
    Ok(Arguments {
        config,
        check,
        game_args,
    })
}
pub fn run_args(args: &[OsString]) -> Result<Value> {
    let args = parse_args(args)?;
    let root = std::env::current_exe()
        .map_err(|e| e.to_string())?
        .parent()
        .ok_or("Launcher has no parent")?
        .to_path_buf();
    // Only a real legacy configuration opts into the old implicit layout.
    // A partial copy install must never masquerade as a missing JSON file,
    // including when an older installation left a config beside the entry.
    let legacy_config = root.join("regional-combat.json");
    let automatic = args.config.is_none()
        && (root.join("regional-combat").exists() || !legacy_config.is_file());
    if automatic && !root.join(portable::BASE_NAME).is_file() {
        return Err(format!(
            "安装文件不完整：缺少 {}。\n请将压缩包内的全部文件及文件夹复制到游戏目录并保持目录结构，再启动游戏根目录的 eu4.exe；不需要创建配置文件。\n当前启动目录：{}",
            portable::BASE_NAME,
            root.display()
        ));
    }
    // Keep preparation and child initialization under the same per-game lock.
    let setup_lock = if automatic {
        Some(launch_lock(&canonical_absolute(
            &root.join(portable::BASE_NAME),
            "game",
        )?)?)
    } else {
        None
    };
    let config_path = match args.config {
        Some(path) => path,
        None if automatic => portable::prepare(&root)?,
        None => legacy_config,
    };
    let verified = validate(&config_path)?;
    let _lock = match setup_lock {
        Some(lock) => lock,
        None => launch_lock(&verified.config.game_exe)?,
    };
    if args.check {
        return Ok(
            json!({"ok":true,"checked_only":true,"game_exe":verified.config.game_exe,"dll_path":verified.config.dll_path,"user_dir":verified.config.user_dir,"sha256":APPROVED_SHA256,"initializer_rva":verified.initializer_rva,"dll_image_size":verified.dll_image_size}),
        );
    }
    launch(&verified, &args.game_args)
}
pub fn show_error(error: &str) {
    let message = wide(OsStr::new(error))
        .unwrap_or_else(|_| "Regional Combat failed".encode_utf16().chain([0]).collect());
    let title: Vec<_> = "EU4 Regional Combat".encode_utf16().chain([0]).collect();
    unsafe {
        MessageBoxW(
            ptr::null_mut(),
            message.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}
pub fn record_error(error: &str) {
    // Validation can fail before a trusted configured log path is available.
    // Keep the launcher's diagnostic beside its executable; --check never calls it.
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            if let Ok(mut file) = OpenOptions::new()
                .create(true)
                .append(true)
                .open(parent.join("regional-combat-launcher-errors.jsonl"))
            {
                let _ = writeln!(
                    file,
                    "{}",
                    json!({"time_ms":SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis(),"event":"launcher-error","error":error})
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn pe_fixture() -> Vec<u8> {
        let mut b = vec![0u8; 0x600];
        b[..2].copy_from_slice(b"MZ");
        let p16 = |b: &mut [u8], o, v: u16| b[o..o + 2].copy_from_slice(&v.to_le_bytes());
        let p32 = |b: &mut [u8], o, v: u32| b[o..o + 4].copy_from_slice(&v.to_le_bytes());
        p32(&mut b, 0x3c, 0x80);
        b[0x80..0x84].copy_from_slice(b"PE\0\0");
        p16(&mut b, 0x84, 0x8664);
        p16(&mut b, 0x86, 1);
        p16(&mut b, 0x94, 0xf0);
        p16(&mut b, 0x96, 0x2000);
        p16(&mut b, 0x98, 0x20b);
        p32(&mut b, 0x98 + 56, 0x2000);
        p32(&mut b, 0x98 + 60, 0x200);
        p32(&mut b, 0x98 + 108, 16);
        p32(&mut b, 0x98 + 112, 0x1000);
        p32(&mut b, 0x98 + 116, 0x100);
        let s = 0x188;
        p32(&mut b, s + 8, 0x400);
        p32(&mut b, s + 12, 0x1000);
        p32(&mut b, s + 16, 0x400);
        p32(&mut b, s + 20, 0x200);
        p32(&mut b, s + 36, 0x60000020);
        p32(&mut b, 0x200 + 20, 1);
        p32(&mut b, 0x200 + 24, 1);
        p32(&mut b, 0x200 + 28, 0x1040);
        p32(&mut b, 0x200 + 32, 0x1044);
        p32(&mut b, 0x200 + 36, 0x1048);
        p32(&mut b, 0x240, 0x1200);
        p32(&mut b, 0x244, 0x1060);
        b[0x260..0x260 + INITIALIZER.len()].copy_from_slice(INITIALIZER);
        b[0x400] = 0xc3;
        b
    }
    #[test]
    fn pe_export_is_rva_not_assumed_aslr_address() {
        let b = pe_fixture();
        let p = Pe::parse(&b, true).unwrap();
        assert_eq!(p.export(INITIALIZER).unwrap(), 0x1200);
        assert_eq!(p.image_size, 0x2000);
        assert!(Pe::parse(&b, false).is_err());
    }
    #[test]
    fn pe_rejects_forwarded_nonexecuting_arch_and_truncation() {
        let mut b = pe_fixture();
        b[0x240..0x244].copy_from_slice(&0x1060u32.to_le_bytes());
        assert!(Pe::parse(&b, true)
            .unwrap()
            .export(INITIALIZER)
            .unwrap_err()
            .contains("forwarded"));
        b = pe_fixture();
        b[0x188 + 36..0x188 + 40].copy_from_slice(&0x40000040u32.to_le_bytes());
        assert!(Pe::parse(&b, true).unwrap().export(INITIALIZER).is_err());
        b = pe_fixture();
        b[0x84..0x86].copy_from_slice(&0x14cu16.to_le_bytes());
        assert!(Pe::parse(&b, true).is_err());
        for n in [0, 2, 63, 0x90, 0x190] {
            assert!(Pe::parse(&pe_fixture()[..n], true).is_err());
        }
    }
    #[test]
    fn unicode_wide_paths_and_normalized_comparison() {
        let w = wide(OsStr::new("C:\\测试目录\\增强.dll")).unwrap();
        assert_eq!(from_wide(&w), PathBuf::from("C:\\测试目录\\增强.dll"));
        assert!(same_path(
            Path::new("\\\\?\\C:\\Stage\\EU4.exe"),
            Path::new("c:/stage/eu4.exe")
        ));
        assert!(wide(OsStr::new("x\0y")).is_err());
    }
    #[test]
    fn config_singleplayer_and_fields_are_typed() {
        let raw = json!({"schema_version":1,"single_player":true,"game_exe":"C:/game/eu4.exe","dll_path":"C:/a.dll","user_dir":"C:/user","log_path":"C:/log.jsonl","ready_path":"C:/ready.json"});
        assert!(serde_json::from_value::<Config>(raw.clone())
            .unwrap()
            .game_args
            .is_empty());
        let mut bad = raw.clone();
        bad["single_player"] = json!(1);
        assert!(serde_json::from_value::<Config>(bad).is_err());
        let mut bad = raw;
        bad["attach_pid"] = json!(123);
        assert!(serde_json::from_value::<Config>(bad).is_err());
    }
    #[test]
    fn flags_reject_attach_pid_before_any_process_operation() {
        assert!(run_args(&["--pid".into(), "123".into()]).is_err());
        assert!(run_args(&["--config".into()]).is_err());
        assert!(run_args(&["--check".into(), "--check".into()]).is_err());
    }
    #[test]
    fn paradox_launch_arguments_forward_verbatim_without_becoming_configuration() {
        let native: Vec<OsString> = [
            "--pdx-launcher-session-token",
            "test-session-value",
            "--paradox-account-userid",
            "",
            "-enabletelemetry",
            "-gdpr-compliant",
        ]
        .into_iter()
        .map(Into::into)
        .collect();
        let parsed = parse_args(&native).unwrap();
        assert_eq!(parsed.game_args, native);
        assert!(parsed.config.is_none());
        assert!(!parsed.check);
        let inline: Vec<OsString> = [
            "--pdx-launcher-session-token=test-session-value",
            "--paradox-account-userid=test-account",
        ]
        .into_iter()
        .map(Into::into)
        .collect();
        assert_eq!(parse_args(&inline).unwrap().game_args, inline);
        let mut mixed = vec![
            "--check".into(),
            "--config".into(),
            "C:/配置/game.json".into(),
        ];
        mixed.extend(native.clone());
        let parsed = parse_args(&mixed).unwrap();
        assert!(parsed.check);
        assert_eq!(parsed.config, Some(PathBuf::from("C:/配置/game.json")));
        assert_eq!(parsed.game_args, native);
    }
    #[test]
    fn malformed_paradox_options_fail_without_echoing_sensitive_values() {
        for invalid in [
            vec!["--pdx-launcher-session-token"],
            vec!["--pdx-launcher-session-token", "--check"],
            vec!["--paradox-account-userid=secret\nvalue"],
            vec!["-gdpr-compliant=secret-value"],
            vec!["--unknown=secret-value"],
        ] {
            let args: Vec<OsString> = invalid.into_iter().map(Into::into).collect();
            let error = parse_args(&args).err().expect("invalid argument accepted");
            assert!(!error.contains("secret"));
        }
    }
    fn product_ready() -> Value {
        json!({"schema_version":1,"ready":true,"pid":123,"runtime":"native-rust","game_sha256":APPROVED_SHA256,"python":false,"frida":false,"single_player_assertion":true})
    }
    #[test]
    fn previous_completed_or_unrelated_product_ready_allows_second_launch() {
        let bytes = serde_json::to_vec(&product_ready()).unwrap();
        reusable_ready(&bytes, |pid| {
            assert_eq!(pid, 123);
            Ok(false)
        })
        .unwrap();
        assert!(reusable_ready(&bytes, |_| Ok(true))
            .unwrap_err()
            .contains("still running"));
    }
    #[test]
    fn arbitrary_or_incomplete_ready_content_never_allows_overwrite() {
        for bytes in [
            b"unrelated user file".to_vec(),
            b"{}".to_vec(),
            b"[]".to_vec(),
        ] {
            assert!(reusable_ready(&bytes, |_| panic!(
                "invalid file must not trigger PID query"
            ))
            .is_err());
        }
        for (key, value) in [
            ("schema_version", json!(2)),
            ("ready", json!(false)),
            ("pid", json!(0)),
            ("runtime", json!("frida")),
            ("game_sha256", json!("other")),
            ("python", json!(true)),
            ("frida", json!(true)),
            ("single_player_assertion", json!(false)),
            ("other_data", json!("keep me")),
        ] {
            let mut record = product_ready();
            record[key] = value;
            assert!(
                reusable_ready(&serde_json::to_vec(&record).unwrap(), |_| panic!(
                    "mismatched record must not trigger PID query"
                ))
                .is_err(),
                "{key}"
            );
        }
    }
    #[test]
    fn uncertain_prior_process_and_untyped_pid_fail_closed() {
        let mut record = product_ready();
        let bytes = serde_json::to_vec(&record).unwrap();
        assert!(reusable_ready(&bytes, |_| Err("access denied".into())).is_err());
        for pid in [
            json!("123"),
            json!(123.0),
            json!(true),
            json!(-1),
            json!(4294967296u64),
        ] {
            record["pid"] = pid;
            assert!(reusable_ready(&serde_json::to_vec(&record).unwrap(), |_| Ok(false)).is_err());
        }
    }
    #[test]
    fn remote_argument_drop_keeps_in_use_allocation_and_frees_completed_one() {
        // Only this test process: no game launch, external PID or remote thread.
        let h = Handle::new(
            unsafe {
                OpenProcess(
                    PROCESS_VM_OPERATION
                        | PROCESS_VM_WRITE
                        | PROCESS_VM_READ
                        | PROCESS_QUERY_INFORMATION,
                    0,
                    GetCurrentProcessId(),
                )
            },
            "test process",
        )
        .unwrap();
        let mut allocation = Remote::copy(&h, b"test\0").unwrap();
        let address = allocation.address;
        allocation.in_use = true;
        drop(allocation);
        let mut info: MEMORY_BASIC_INFORMATION = unsafe { zeroed() };
        assert_eq!(
            unsafe { VirtualQuery(address, &mut info, size_of::<MEMORY_BASIC_INFORMATION>()) },
            size_of::<MEMORY_BASIC_INFORMATION>()
        );
        assert_eq!(
            info.State, MEM_COMMIT,
            "timed-out/in-use argument must survive RAII drop"
        );
        assert_ne!(
            unsafe { VirtualFreeEx(h.0, address, 0, MEM_RELEASE) },
            0,
            "test has no actual thread, so explicit cleanup is safe"
        );
        let allocation = Remote::copy(&h, b"done\0").unwrap();
        let address = allocation.address;
        drop(allocation);
        assert_eq!(
            unsafe { VirtualQuery(address, &mut info, size_of::<MEMORY_BASIC_INFORMATION>()) },
            size_of::<MEMORY_BASIC_INFORMATION>()
        );
        assert_eq!(
            info.State, MEM_FREE,
            "completed argument should be released"
        );
    }
}
