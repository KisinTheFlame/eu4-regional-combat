//! Explicit loader-thread entry. No filesystem or hook work in DllMain.
use crate::{memory::Memory, Result};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use windows_sys::Win32::System::LibraryLoader::{
    GetModuleHandleExW, GetModuleHandleW, GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
    GET_MODULE_HANDLE_EX_FLAG_PIN,
};
pub const GAME_SHA256: &str = "97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e";
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Configuration {
    schema_version: u32,
    single_player: bool,
    game_exe: PathBuf,
    dll_path: PathBuf,
    user_dir: PathBuf,
    log_path: PathBuf,
    ready_path: PathBuf,
    #[serde(default)]
    game_args: Vec<String>,
    #[serde(default, rename = "game_dir")]
    _game_dir: Option<PathBuf>,
}
static STARTED: AtomicBool = AtomicBool::new(false);
fn hash(path: &std::path::Path) -> Result<String> {
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut h = Sha256::new();
    let mut bytes = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut bytes).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        h.update(&bytes[..n]);
    }
    Ok(format!("{:x}", h.finalize()))
}
fn same_path(a: &std::path::Path, b: &std::path::Path) -> Result<bool> {
    Ok(std::fs::canonicalize(a)
        .map_err(|e| e.to_string())?
        .to_string_lossy()
        .to_lowercase()
        == std::fs::canonicalize(b)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .to_lowercase())
}
fn run(path: PathBuf) -> Result<()> {
    let file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    file.take(65537)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > 65536 {
        return Err("Config file exceeds bound".into());
    }
    let c: Configuration = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    if c.schema_version != 1
        || !c.single_player
        || ![
            &c.game_exe,
            &c.dll_path,
            &c.user_dir,
            &c.log_path,
            &c.ready_path,
        ]
        .iter()
        .all(|p| p.is_absolute())
        || c.game_args.iter().any(|a| a.contains('\0'))
    {
        return Err("Invalid native launch configuration".into());
    }
    if !same_path(
        &c.game_exe,
        &std::env::current_exe().map_err(|e| e.to_string())?,
    )? || hash(&c.game_exe)? != GAME_SHA256
    {
        return Err("Unsupported game executable identity".into());
    }
    // Pin this DLL for the game lifetime: game-owned UI callbacks must never point
    // into unloaded code, even if initialization later fails.
    let mut module = std::ptr::null_mut();
    if unsafe {
        GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
            RegionalCombatInitialize as *const () as _,
            &mut module,
        )
    } == 0
    {
        return Err("Unable to pin native DLL".into());
    }
    let mut name = vec![0u16; 32768];
    let n = unsafe {
        windows_sys::Win32::System::LibraryLoader::GetModuleFileNameW(
            module,
            name.as_mut_ptr(),
            name.len() as u32,
        )
    } as usize;
    if n == 0
        || n == name.len()
        || !same_path(
            &PathBuf::from(String::from_utf16(&name[..n]).map_err(|e| e.to_string())?),
            &c.dll_path,
        )?
    {
        return Err("Loaded DLL path differs from configuration".into());
    }
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&c.log_path)
        .map_err(|e| e.to_string())?;
    std::thread::Builder::new()
        .name("regional-combat-log".into())
        .spawn(move || {
            let mut log = std::io::BufWriter::new(log);
            loop {
                let items = {
                    let mut queue = crate::EVENTS.lock().unwrap_or_else(|e| e.into_inner());
                    std::mem::take(&mut *queue)
                };
                for mut item in items {
                    item["pid"] = json!(std::process::id());
                    item["time_ms"] = json!(std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_millis());
                    if let Ok(line) = serde_json::to_vec(&item) {
                        let _ = log.write_all(&line);
                        let _ = log.write_all(b"\n");
                    }
                }
                let _ = log.flush();
                std::thread::sleep(Duration::from_millis(50));
            }
        })
        .map_err(|e| e.to_string())?;
    let m = Memory {
        base: unsafe { GetModuleHandleW(std::ptr::null()) } as usize,
    };
    if m.base == 0 {
        return Err("Missing executable module".into());
    }
    let ready = json!({"schema_version":1,"ready":true,"pid":std::process::id(),"runtime":"native-rust","game_sha256":GAME_SHA256,"python":false,"frida":false,"single_player_assertion":true});
    let initialized = (|| -> Result<()> {
        crate::runtime::install(m, crate::localization::labels()?)?;
        crate::saves::initialize(
            m,
            c.user_dir.join("regional-combat"),
            crate::saves::Callbacks {
                freeze: crate::runtime::freeze,
                load_begin: crate::runtime::load_begin,
                restore: crate::runtime::restore,
            },
        )?;
        crate::hooks::enable_all()?;
        std::fs::write(
            &c.ready_path,
            serde_json::to_vec_pretty(&ready).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })();
    if let Err(error) = initialized {
        crate::emit(json!({"event":"initialization-failed","error":error}));
        let _ = crate::hooks::disable_all();
        return Err(error);
    }
    crate::emit(json!({"event":"native-ready","details":ready}));
    Ok(())
}
/// Called only after LoadLibrary completed, from the launcher's remote thread.
/// `argument` is a NUL-terminated UTF-8 absolute config path (max 64 KiB).
#[no_mangle]
pub extern "system" fn RegionalCombatInitialize(argument: *mut std::ffi::c_void) -> u32 {
    if STARTED.swap(true, Ordering::SeqCst) {
        return 2;
    }
    let result = std::panic::catch_unwind(|| -> Result<()> {
        let memory = Memory { base: 0 };
        let mut bytes = Vec::new();
        for offset in 0..65536 {
            let byte = memory.u8((argument as usize)
                .checked_add(offset)
                .ok_or("Config pointer overflow")?)?;
            if byte == 0 {
                let path = PathBuf::from(String::from_utf8(bytes).map_err(|e| e.to_string())?);
                if !path.is_absolute() {
                    return Err("Config path must be absolute".into());
                }
                return run(path);
            }
            bytes.push(byte);
        }
        Err("Config path exceeds bound".into())
    });
    match result {
        Ok(Ok(())) => 0,
        Ok(Err(error)) => {
            crate::emit(json!({"event":"initialization-error","error":error}));
            1
        }
        Err(_) => {
            crate::emit(json!({"event":"initialization-panic"}));
            3
        }
    }
}
