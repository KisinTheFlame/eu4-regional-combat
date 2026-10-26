//! Native save coordination for the approved unrestricted executable.
//! ABI evidence: docs/native-save-findings.txt and docs/native-save-bridge.txt.
//! C++ observer thunks forward original game calls without a Rust frame. Rust
//! callbacks only inspect before/after state, and never call the original hook.
//! Loader byte buffering before 5CDC60 remains an explicitly unclosed boundary.
use crate::hooks::HookFrame;
use crate::{memory::Memory, Result};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    cell::RefCell,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    rc::{Rc, Weak},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

const MAX_SAVE: u64 = 512 * 1024 * 1024;
const MAX_JSON: usize = 4_000_000;
const MAX_ARMIES: usize = 100_000;
const IO_BUDGET: Duration = Duration::from_secs(3);
const RESTORE_BUDGET: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct StoredArmy {
    pub army_id: String,
    pub generation: String,
    pub enabled: bool,
    pub center: u32,
    pub radius: i32,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    pub version: u32,
    pub armies: Vec<StoredArmy>,
}
impl Snapshot {
    pub fn empty() -> Self {
        Self {
            version: 1,
            armies: Vec::new(),
        }
    }
    pub fn validate(&self) -> Result<()> {
        if self.version != 1 || self.armies.len() > MAX_ARMIES {
            return Err("Unsupported task snapshot".into());
        }
        let mut ids = std::collections::HashSet::new();
        for a in &self.armies {
            let id = decimal_id(&a.army_id)?;
            decimal_id(&a.generation)?;
            if id == 0
                || !ids.insert(id)
                || a.center == 0
                || a.center > 1_000_000
                || !(0..=1_000_000).contains(&a.radius)
            {
                return Err("Invalid/duplicate army configuration".into());
            }
        }
        Ok(())
    }
}
fn decimal_id(s: &str) -> Result<u64> {
    if s.is_empty()
        || s.len() > 20
        || (s.len() > 1 && s.starts_with('0'))
        || !s.bytes().all(|c| c.is_ascii_digit())
    {
        return Err("Expected canonical decimal uint64".into());
    }
    s.parse::<u64>()
        .map_err(|_| "Army identifier overflow".into())
}
#[derive(Clone, Debug)]
pub struct RestoreReport {
    pub snapshot: Snapshot,
    pub day: i32,
    pub session_id: String,
}
#[derive(Clone, Copy)]
pub struct Callbacks {
    pub freeze: fn() -> Result<Snapshot>,
    pub load_begin: fn(),
    pub restore: fn(&Snapshot) -> Result<RestoreReport>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Identity {
    absolute_path: String,
    sha256: String,
    size: u64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Provenance {
    kind: String,
    source_identity: Identity,
    source_load_id: u64,
    source_day: i32,
    source_session_id: String,
    native_restore_session: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Sidecar {
    schema: u32,
    identity: Identity,
    day: i32,
    session_id: String,
    save_id: u64,
    snapshot: Snapshot,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    provenance: Option<Provenance>,
}
fn valid_session(s: &str) -> bool {
    !s.is_empty() && s.len() <= 256
}
fn valid_identity(i: &Identity) -> bool {
    Path::new(&i.absolute_path).is_absolute()
        && i.size > 0
        && i.size <= MAX_SAVE
        && i.sha256.len() == 64
        && i.sha256
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn normalize(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute()
        || path
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.eq_ignore_ascii_case("eu4"))
            != Some(true)
    {
        return Err("Expected absolute .eu4 path".into());
    }
    let p = fs::canonicalize(path).map_err(|e| e.to_string())?;
    if !p.is_file() {
        return Err("Save is not a regular file".into());
    }
    Ok(p)
}
fn slot(path: &Path) -> Result<String> {
    let mut s = path.to_str().ok_or("Non-Unicode save path")?.to_string();
    #[cfg(windows)]
    {
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            s = format!(r"\\{}", rest);
        } else if let Some(rest) = s.strip_prefix(r"\\?\") {
            s = rest.to_string();
        }
        s = s.replace('/', "\\").to_lowercase();
    }
    Ok(s)
}
struct LockedSave {
    _file: File,
    identity: Identity,
}
impl LockedSave {
    fn open(path: &Path) -> Result<Self> {
        let path = normalize(path)?;
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(1);
        }
        let mut file = options
            .open(&path)
            .map_err(|e| format!("Save read lock: {e}"))?;
        let before = file.metadata().map_err(|e| e.to_string())?;
        if before.len() == 0 || before.len() > MAX_SAVE {
            return Err("Save size bound".into());
        }
        let start = Instant::now();
        let mut sha = Sha256::new();
        let mut count = 0u64;
        let mut buf = vec![0u8; 1024 * 1024];
        loop {
            if start.elapsed() > IO_BUDGET {
                return Err("Save hashing time budget".into());
            }
            let n = file.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            count += n as u64;
            if count > MAX_SAVE {
                return Err("Save grew beyond bound".into());
            }
            sha.update(&buf[..n]);
        }
        let after = file.metadata().map_err(|e| e.to_string())?;
        if count != before.len()
            || after.len() != before.len()
            || before.modified().ok() != after.modified().ok()
        {
            return Err("Save changed while hashing".into());
        }
        Ok(Self {
            _file: file,
            identity: Identity {
                absolute_path: slot(&path)?,
                sha256: hex(&sha.finalize()),
                size: count,
            },
        })
    }
}
#[derive(Clone)]
struct Store {
    directory: PathBuf,
}
impl Store {
    fn path(&self, id: &Identity) -> PathBuf {
        self.directory.join(format!(
            "{}-{}.runtime.json",
            hex(&Sha256::digest(id.absolute_path.as_bytes())),
            id.sha256
        ))
    }
    fn read(&self, id: &Identity, day: i32) -> Result<Option<Snapshot>> {
        let path = self.path(id);
        let file = match File::open(path) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        let mut raw = Vec::new();
        file.take((MAX_JSON + 1) as u64)
            .read_to_end(&mut raw)
            .map_err(|e| e.to_string())?;
        if raw.len() > MAX_JSON {
            return Err("Sidecar size bound".into());
        }
        let value: Sidecar = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
        if value.schema != 1
            || value.identity != *id
            || value.day != day
            || !valid_identity(&value.identity)
            || !valid_session(&value.session_id)
            || (value.save_id == 0 || value.save_id > ((1u64 << 53) - 1))
        {
            return Err("Sidecar identity/day/schema mismatch".into());
        }
        value.snapshot.validate()?;
        if let Some(p) = value.provenance {
            if p.kind != "validated-startup-restore"
                || !valid_identity(&p.source_identity)
                || p.source_identity.absolute_path != id.absolute_path
                || (p.source_load_id == 0 || p.source_load_id > ((1u64 << 53) - 1))
                || p.source_day != day
                || p.source_session_id != value.session_id
                || !valid_session(&p.native_restore_session)
            {
                return Err("Invalid sidecar provenance".into());
            }
        }
        Ok(Some(value.snapshot))
    }
    fn write(&self, value: &Sidecar, validate_current: impl Fn() -> Result<()>) -> Result<PathBuf> {
        value.snapshot.validate()?;
        let data = serde_json::to_vec(value).map_err(|e| e.to_string())?;
        if data.len() > MAX_JSON {
            return Err("Sidecar size bound".into());
        }
        fs::create_dir_all(&self.directory).map_err(|e| e.to_string())?;
        static TEMP: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let temp = self.directory.join(format!(
            ".rc-native-{}-{}.tmp",
            std::process::id(),
            TEMP.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let result = (|| {
            let mut f = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temp)
                .map_err(|e| e.to_string())?;
            f.write_all(&data).map_err(|e| e.to_string())?;
            f.sync_all().map_err(|e| e.to_string())?;
            drop(f);
            validate_current()?;
            let dest = self.path(&value.identity);
            replace_file(&temp, &dest)?;
            Ok(dest)
        })();
        let _ = fs::remove_file(&temp);
        result
    }
}
#[cfg(windows)]
fn replace_file(from: &Path, to: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(a: *const u16, b: *const u16, flags: u32) -> i32;
    }
    let a: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let b: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    if unsafe { MoveFileExW(a.as_ptr(), b.as_ptr(), 1 | 8) } == 0 {
        Err(std::io::Error::last_os_error().to_string())
    } else {
        Ok(())
    }
}
#[cfg(not(windows))]
fn replace_file(from: &Path, to: &Path) -> Result<()> {
    fs::rename(from, to).map_err(|e| e.to_string())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct World {
    pointer: usize,
    day: i32,
    daily: u8,
}
struct Context {
    memory: Memory,
    store: Store,
    callbacks: Callbacks,
}
static CONTEXT: OnceLock<Context> = OnceLock::new();
static LOAD_DEPTH: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
/// Covers the entire original native loader, including entry/exit errors.
pub fn load_in_progress() -> bool {
    LOAD_DEPTH.load(std::sync::atomic::Ordering::SeqCst) != 0
}
struct LoadExit;
impl Drop for LoadExit {
    fn drop(&mut self) {
        // Never wrap on an unmatched exit. Observer registration supplies paired
        // calls; native exceptions still execute the C++ observer's finally.
        let _ = LOAD_DEPTH.fetch_update(
            std::sync::atomic::Ordering::SeqCst,
            std::sync::atomic::Ordering::SeqCst,
            |n| Some(n.saturating_sub(1)),
        );
    }
}
#[derive(Default)]
struct State {
    epoch: u64,
    sequence: u64,
    pending: Option<Pending>,
}
static STATE: Mutex<State> = Mutex::new(State {
    epoch: 0,
    sequence: 0,
    pending: None,
});
#[derive(Clone)]
struct Pending {
    load_id: u64,
    epoch: u64,
    world: World,
    source: Identity,
    snapshot: Snapshot,
    expires: Instant,
    receipt: Option<Receipt>,
    revision: u64,
    restoring: bool,
}
#[derive(Clone)]
struct Receipt {
    identity: Identity,
    save_id: u64,
    epoch: u64,
    day: i32,
    revision: u64,
}
fn state() -> Result<std::sync::MutexGuard<'static, State>> {
    STATE.lock().map_err(|_| "Save state lock poisoned".into())
}
fn context() -> Result<&'static Context> {
    CONTEXT.get().ok_or("Save bridge not initialized".into())
}
fn session(epoch: u64) -> String {
    format!("regional-combat-native/{}/load/{epoch}", std::process::id())
}
fn read<T: Copy>(m: Memory, p: usize) -> Result<T> {
    let bytes = m.bytes(p, std::mem::size_of::<T>())?;
    Ok(unsafe { std::ptr::read_unaligned(bytes.as_ptr() as *const T) })
}
fn world(m: Memory) -> Result<World> {
    let p: usize = read(m, m.at(0x233fe78))?;
    Ok(World {
        pointer: p,
        day: read(m, p + 0x1dd0)?,
        daily: read(m, p + 0x1e10)?,
    })
}
fn cstring(m: Memory, p: usize, wide: bool) -> Result<String> {
    if wide {
        let mut chars = Vec::new();
        for n in 0..4096 {
            let c: u16 = read(m, p + n * 2)?;
            if c == 0 {
                return String::from_utf16(&chars).map_err(|e| e.to_string());
            }
            chars.push(c);
        }
    } else {
        let mut chars = Vec::new();
        for n in 0..4096 {
            let c: u8 = read(m, p + n)?;
            if c == 0 {
                return String::from_utf8(chars).map_err(|e| e.to_string());
            }
            chars.push(c);
        }
    }
    Err("Native save path bound".into())
}
fn engine_path(m: Memory, p: usize) -> Result<(String, usize)> {
    let len: u64 = read(m, p + 16)?;
    let cap: u64 = read(m, p + 24)?;
    if len == 0 || len > 4095 || cap < len || cap > 1_048_576 {
        return Err("Native engine path bounds".into());
    }
    let data = if cap <= 15 { p } else { read::<usize>(m, p)? };
    m.readable(data, len as usize + 1)?;
    if read::<u8>(m, data + len as usize)? != 0 {
        return Err("Native engine path terminator".into());
    }
    let s = String::from_utf8(m.bytes(data, len as usize)?).map_err(|e| e.to_string())?;
    Ok((s, data))
}

type SaveRef = Rc<RefCell<SaveTxn>>;
type LocalRef = Rc<RefCell<LocalTxn>>;
type MoveRef = Rc<RefCell<MoveTxn>>;
struct SaveTxn {
    id: u64,
    request: usize,
    epoch: u64,
    world: World,
    snapshot: Snapshot,
    locals: Vec<LocalRef>,
    moves: Vec<MoveRef>,
}
struct LocalTxn {
    save: Weak<RefCell<SaveTxn>>,
    kind: u8,
    success: bool,
    closed: bool,
}
struct MoveTxn {
    local: LocalRef,
    absolute: Option<PathBuf>,
    absolute_ok: bool,
    helper_ok: bool,
}
struct LoadTxn {
    id: u64,
    epoch: u64,
    world: usize,
    success: usize,
    locked: Option<LockedSave>,
    error: Option<String>,
}
enum Record {
    Ignored,
    Save(SaveRef),
    Local(LocalRef),
    Close(Option<LocalRef>),
    Move(MoveRef),
    Absolute(Option<(MoveRef, PathBuf)>),
    Load(LoadTxn),
}
thread_local! { static STACK:RefCell<Vec<(usize,Record)>>=const {RefCell::new(Vec::new())}; }
fn save_ancestor() -> Option<SaveRef> {
    STACK.with(|s| {
        s.borrow().iter().rev().find_map(|(_, r)| match r {
            Record::Save(x) => Some(x.clone()),
            _ => None,
        })
    })
}
fn local_ancestor() -> Option<LocalRef> {
    STACK.with(|s| {
        s.borrow().iter().rev().find_map(|(_, r)| match r {
            Record::Local(x) => Some(x.clone()),
            _ => None,
        })
    })
}
fn move_ancestor() -> Option<MoveRef> {
    STACK.with(|s| {
        s.borrow().iter().rev().find_map(|(_, r)| match r {
            Record::Move(x) => Some(x.clone()),
            _ => None,
        })
    })
}
fn push(slot: usize, r: Record) {
    STACK.with(|s| s.borrow_mut().push((slot, r)));
}
fn pop(slot: usize) -> Result<Record> {
    STACK.with(|s| match s.borrow_mut().pop() {
        Some((id, r)) if id == slot => Ok(r),
        _ => Err("Save callback nesting mismatch".into()),
    })
}
fn record_error(error: String) {
    crate::emit(json!({"source":"rc-native-saves","event":"error","reason":error}));
}
fn before(frame: *mut HookFrame, f: impl FnOnce(&HookFrame) -> Result<Record>) {
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let h = unsafe { &*frame };
        push(h.slot, Record::Ignored);
        match f(h) {
            Ok(record) => STACK.with(|s| {
                let mut s = s.borrow_mut();
                if let Some((slot, r)) = s.last_mut() {
                    if *slot == h.slot {
                        *r = record;
                    }
                }
            }),
            Err(e) => record_error(e),
        }
    }));
    if result.is_err() {
        record_error("Panic contained in save observer entry".into());
    }
}
fn after(frame: *mut HookFrame, f: impl FnOnce(&HookFrame, Record) -> Result<()>) {
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let h = unsafe { &*frame };
        pop(h.slot).and_then(|record| {
            if h.fault != 0 {
                drop(record);
                invalidate_pending();
                Err("Native call unwound; save evidence discarded".into())
            } else {
                f(h, record)
            }
        })
    }));
    match result {
        Ok(Ok(())) => {}
        Ok(Err(e)) => record_error(e),
        Err(_) => record_error("Panic contained in save observer return".into()),
    }
}
extern "C" fn save_before(frame: *mut HookFrame) {
    before(frame, |h| {
        let c = context()?;
        let w = world(c.memory)?;
        if w.daily > 1 {
            return Err("Invalid daily save flag".into());
        }
        let (id, epoch) = {
            let mut s = state()?;
            s.sequence += 1;
            let id = s.sequence;
            if let Some(p) = &mut s.pending {
                p.receipt = None;
                p.revision += 1;
            }
            (id, s.epoch)
        };
        let snapshot = (c.callbacks.freeze)()?;
        snapshot.validate()?;
        Ok(Record::Save(Rc::new(RefCell::new(SaveTxn {
            id,
            request: h.args[0],
            epoch,
            world: w,
            snapshot,
            locals: vec![],
            moves: vec![],
        }))))
    });
}
extern "C" fn save_after(frame: *mut HookFrame) {
    after(frame, |h, r| {
        let Record::Save(save) = r else { return Ok(()) };
        let save = save.borrow();
        let c = context()?;
        if h.result as u32 != 0
            || world(c.memory)? != save.world
            || state()?.epoch != save.epoch
            || save.locals.len() != 1
            || save.moves.len() != 1
        {
            return Err("Incomplete save completion evidence".into());
        }
        let local = save.locals[0].borrow();
        let moved = save.moves[0].borrow();
        if !Rc::ptr_eq(&moved.local, &save.locals[0])
            || !local.success
            || !local.closed
            || !moved.absolute_ok
            || !moved.helper_ok
        {
            return Err("Native writer close/final move failed".into());
        }
        let path = moved
            .absolute
            .as_ref()
            .ok_or("Missing absolute save path")?;
        let locked = LockedSave::open(path)?;
        let id = &locked.identity;
        let pending = {
            let s = state()?;
            s.pending.clone()
        };
        if save.snapshot.armies.is_empty() {
            if let Some(p) = pending.filter(|p| p.epoch == save.epoch && p.expires > Instant::now())
            {
                startup_changed(&p, id, save.world.day, save.epoch)?;
                if c.store.read(&p.source, p.world.day)?.as_ref() != Some(&p.snapshot) {
                    return Err("Authenticated source sidecar changed".into());
                }
                if p.source == *id {
                    crate::emit(json!({"event":"sidecar-preserved","save_id":save.id}));
                    return Ok(());
                }
                let mut s = state()?;
                let current = s.pending.as_mut().ok_or("Startup restore superseded")?;
                if current.load_id != p.load_id || current.epoch != p.epoch {
                    return Err("Startup load superseded".into());
                }
                current.receipt = Some(Receipt {
                    identity: id.clone(),
                    save_id: save.id,
                    epoch: save.epoch,
                    day: save.world.day,
                    revision: current.revision,
                });
                drop(s);
                crate::emit(
                    json!({"event":"sidecar-deferred","save_id":save.id,"sha256":id.sha256}),
                );
                return Ok(());
            }
        }
        let value = Sidecar {
            schema: 1,
            identity: id.clone(),
            day: save.world.day,
            session_id: session(save.epoch),
            save_id: save.id,
            snapshot: save.snapshot.clone(),
            provenance: None,
        };
        let dest = c.store.write(&value, || {
            if state()?.epoch == save.epoch {
                Ok(())
            } else {
                Err("Save session superseded".into())
            }
        })?;
        crate::emit(json!({"event":"sidecar-saved","path":dest}));
        Ok(())
    });
}
fn local_before(frame: *mut HookFrame, kind: u8) {
    before(frame, |h| {
        let Some(save) = save_ancestor() else {
            return Ok(Record::Ignored);
        };
        if save.borrow().request != h.args[0] {
            return Err("Save request pointer mismatch".into());
        }
        let local = Rc::new(RefCell::new(LocalTxn {
            save: Rc::downgrade(&save),
            kind,
            success: false,
            closed: false,
        }));
        save.borrow_mut().locals.push(local.clone());
        Ok(Record::Local(local))
    });
}
extern "C" fn normal_before(f: *mut HookFrame) {
    local_before(f, 0)
}
extern "C" fn ironman_before(f: *mut HookFrame) {
    local_before(f, 1)
}
extern "C" fn local_after(f: *mut HookFrame) {
    after(f, |h, r| {
        if let Record::Local(x) = r {
            x.borrow_mut().success = h.result as u32 == 0;
        }
        Ok(())
    });
}
extern "C" fn close_before(f: *mut HookFrame) {
    before(f, |h| {
        let local = local_ancestor().filter(|l| {
            h.return_address
                == context().unwrap().memory.at(if l.borrow().kind == 0 {
                    0x5c6c51
                } else {
                    0x5c820f
                })
        });
        Ok(Record::Close(local))
    });
}
extern "C" fn close_after(f: *mut HookFrame) {
    after(f, |h, r| {
        if let Record::Close(Some(x)) = r {
            x.borrow_mut().closed = h.result as u32 == 1;
        }
        Ok(())
    });
}
extern "C" fn move_before(f: *mut HookFrame) {
    before(f, |h| {
        let c = context()?;
        let Some(local) = local_ancestor() else {
            return Ok(Record::Ignored);
        };
        if h.return_address
            != c.memory.at(if local.borrow().kind == 0 {
                0x5c788d
            } else {
                0x5c88f4
            })
        {
            return Ok(Record::Ignored);
        }
        let save = local
            .borrow()
            .save
            .upgrade()
            .ok_or("Expired save context")?;
        let moved = Rc::new(RefCell::new(MoveTxn {
            local,
            absolute: None,
            absolute_ok: false,
            helper_ok: false,
        }));
        save.borrow_mut().moves.push(moved.clone());
        Ok(Record::Move(moved))
    });
}
extern "C" fn move_after(f: *mut HookFrame) {
    after(f, |h, r| {
        if let Record::Move(x) = r {
            x.borrow_mut().helper_ok = h.result & 255 == 1;
        }
        Ok(())
    });
}
extern "C" fn absolute_before(f: *mut HookFrame) {
    before(f, |h| {
        let c = context()?;
        if h.return_address != c.memory.at(0x171614f) {
            return Ok(Record::Absolute(None));
        }
        let Some(m) = move_ancestor() else {
            return Ok(Record::Absolute(None));
        };
        let path = PathBuf::from(cstring(c.memory, h.args[1], true)?);
        Ok(Record::Absolute(Some((m, path))))
    });
}
extern "C" fn absolute_after(f: *mut HookFrame) {
    after(f, |h, r| {
        if let Record::Absolute(Some((m, path))) = r {
            let mut m = m.borrow_mut();
            m.absolute = Some(path);
            m.absolute_ok = h.result as u32 == 0;
        }
        Ok(())
    });
}
extern "C" fn load_before(f: *mut HookFrame) {
    LOAD_DEPTH.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    before(f, |h| {
        let c = context()?;
        let (id, epoch) = {
            let mut s = state()?;
            s.epoch += 1;
            s.sequence += 1;
            s.pending = None;
            (s.sequence, s.epoch)
        };
        (c.callbacks.load_begin)();
        let mut txn = LoadTxn {
            id,
            epoch,
            world: h.args[2],
            success: h.args[1],
            locked: None,
            error: None,
        };
        let binding = (|| {
            let file: usize = read(c.memory, h.args[0])?;
            let (path, data) = engine_path(c.memory, file + 0x18)?;
            let root = c.memory.call(c.memory.at(0x19f7530), &[data])?;
            if root == 0 {
                return Err("Loaded virtual path has no real directory".into());
            }
            let root = PathBuf::from(cstring(c.memory, root, false)?);
            LockedSave::open(&root.join(path))
        })();
        match binding {
            Ok(locked) => txn.locked = Some(locked),
            Err(e) => txn.error = Some(e),
        }
        crate::emit(json!({"event":"load-start","load_id":id,"epoch":epoch}));
        Ok(Record::Load(txn))
    });
}
extern "C" fn load_after(f: *mut HookFrame) {
    let _exit = LoadExit;
    after(f, |h, r| {
        let Record::Load(txn) = r else { return Ok(()) };
        let c = context()?;
        if let Some(e) = txn.error {
            return Err(e);
        }
        if h.result == usize::MAX {
            return Err("Native load unwound; file binding released".into());
        }
        let w = world(c.memory)?;
        if h.result != txn.success
            || read::<u8>(c.memory, txn.success)? != 1
            || w.pointer != txn.world
            || w.daily != 0
            || state()?.epoch != txn.epoch
        {
            return Err("Native load did not establish current world".into());
        }
        let locked = txn.locked.ok_or("No authenticated loaded file")?;
        let snapshot = c.store.read(&locked.identity, w.day)?;
        if let Some(snapshot) = snapshot.filter(|s| !s.armies.is_empty()) {
            state()?.pending = Some(Pending {
                load_id: txn.id,
                epoch: txn.epoch,
                world: w,
                source: locked.identity.clone(),
                snapshot,
                expires: Instant::now() + RESTORE_BUDGET,
                receipt: None,
                revision: 0,
                restoring: false,
            });
        }
        crate::emit(
            json!({"event":"load-success","load_id":txn.id,"day":w.day,"loaded_bytes_digest_verified":false}),
        );
        Ok(())
    });
}

/// Register all observers before enabling hooks. Exact base hash is the owner's gate.
pub fn initialize(memory: Memory, directory: PathBuf, callbacks: Callbacks) -> Result<()> {
    if CONTEXT.get().is_some() {
        return Err("Native save bridge already initialized".into());
    }
    if !directory.is_absolute() {
        return Err("Sidecar directory must be absolute".into());
    }
    let prefixes: [(usize, &[u8]); 8] = [
        (
            0x5cbde0,
            &[
                0x48, 0x89, 0x5c, 0x24, 0x10, 0x57, 0x48, 0x83, 0xec, 0x20, 0x48, 0x8b, 0xf9, 0xe8,
                0xbe, 0x49,
            ],
        ),
        (
            0x5c6500,
            &[
                0x48, 0x89, 0x5c, 0x24, 0x10, 0x48, 0x89, 0x74, 0x24, 0x18, 0x57, 0x41, 0x54, 0x41,
                0x55, 0x41,
            ],
        ),
        (
            0x5c7ac0,
            &[
                0x48, 0x89, 0x5c, 0x24, 0x18, 0x48, 0x89, 0x74, 0x24, 0x20, 0x57, 0x41, 0x54, 0x41,
                0x55, 0x41,
            ],
        ),
        (
            0x19f66c0,
            &[
                0x48, 0x89, 0x5c, 0x24, 0x08, 0x57, 0x48, 0x83, 0xec, 0x20, 0x48, 0x8b, 0xf9, 0x48,
                0x8b, 0x0d,
            ],
        ),
        (
            0x1715bb0,
            &[
                0x48, 0x89, 0x5c, 0x24, 0x08, 0x48, 0x89, 0x74, 0x24, 0x10, 0x48, 0x89, 0x7c, 0x24,
                0x20, 0x55,
            ],
        ),
        (
            0x1a5ed40,
            &[
                0x48, 0x83, 0xec, 0x28, 0x41, 0xb8, 0x02, 0, 0, 0, 0xff, 0x15, 0x90, 0x76, 0x10, 0,
            ],
        ),
        (
            0x19f7530,
            &[
                0x48, 0x83, 0xec, 0x28, 0xe8, 0x37, 0x38, 0, 0, 0x48, 0x85, 0xc0, 0x74, 0x09, 0x48,
                0x8b,
            ],
        ),
        (
            0x5cdc60,
            &[
                0x48, 0x89, 0x5c, 0x24, 0x18, 0x55, 0x56, 0x57, 0x48, 0x8b, 0xec, 0x48, 0x81, 0xec,
                0x80, 0,
            ],
        ),
    ];
    for (rva, expected) in prefixes {
        let bytes = memory.bytes(memory.at(rva), expected.len())?;
        if bytes != expected {
            return Err(format!("Save ABI prefix mismatch {rva:x}"));
        }
    }
    CONTEXT
        .set(Context {
            memory,
            store: Store { directory },
            callbacks,
        })
        .map_err(|_| "Save context already set")?;
    type Callback = extern "C" fn(*mut HookFrame);
    for (rva, argc, pre, post) in [
        (0x5cbde0, 1, save_before as Callback, save_after as Callback),
        (0x5c6500, 1, normal_before, local_after),
        (0x5c7ac0, 1, ironman_before, local_after),
        (0x19f66c0, 1, close_before, close_after),
        (0x1715bb0, 2, move_before, move_after),
        (0x1a5ed40, 2, absolute_before, absolute_after),
        (0x5cdc60, 4, load_before, load_after),
    ] {
        crate::hooks::observe(memory.at(rva), argc, Some(pre), Some(post))?;
    }
    Ok(())
}
/// Call on external user configuration/manual/defeat/new-session changes.
pub fn invalidate_pending() {
    if let Ok(mut s) = STATE.lock() {
        s.pending = None;
    }
}
fn restored_subset(source: &Snapshot, actual: &Snapshot) -> Result<()> {
    actual.validate()?;
    for a in &actual.armies {
        if !source.armies.iter().any(|b| {
            a.army_id == b.army_id
                && a.enabled == b.enabled
                && a.center == b.center
                && a.radius == b.radius
        }) {
            return Err("Native restored config differs from authenticated source".into());
        }
    }
    Ok(())
}
fn startup_changed(p: &Pending, id: &Identity, day: i32, epoch: u64) -> Result<bool> {
    if p.expires <= Instant::now()
        || p.source.absolute_path != id.absolute_path
        || p.world.day != day
        || p.epoch != epoch
    {
        return Err("Startup save slot/day/session/expiry mismatch".into());
    }
    Ok(p.source != *id)
}
fn receipt_matches(p: &Pending, r: &Receipt) -> bool {
    r.revision == p.revision
        && r.epoch == p.epoch
        && r.day == p.world.day
        && r.identity.absolute_path == p.source.absolute_path
        && p.expires > Instant::now()
}
fn invoke_restore(
    callback: fn(&Snapshot) -> Result<RestoreReport>,
    snapshot: &Snapshot,
) -> Result<RestoreReport> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| callback(snapshot)))
        .map_err(|_| "Panic contained in native task restoration".to_string())?
}
/// Invoke only on the runtime's verified UI thread, outside daily updates.
pub fn pump() -> Result<bool> {
    if load_in_progress() {
        return Ok(false);
    }
    let c = context()?;
    let w = world(c.memory)?;
    if w.daily != 0 {
        return Ok(false);
    }
    let p = {
        let mut s = state()?;
        let Some(p) = &mut s.pending else {
            return Ok(false);
        };
        if p.expires <= Instant::now() {
            s.pending = None;
            return Ok(false);
        }
        if p.restoring {
            return Ok(false);
        }
        if p.world.pointer != w.pointer || p.world.day != w.day {
            s.pending = None;
            return Err("Pending restore world/day changed".into());
        }
        p.restoring = true;
        p.clone()
    };
    // Convert a runtime callback panic into the normal failure path so pending
    // state is cleared below and cannot remain marked as restoring.
    let result = invoke_restore(c.callbacks.restore, &p.snapshot);
    let outcome = (|| {
        let restored = result?;
        restored_subset(&p.snapshot, &restored.snapshot)?;
        if restored.day != p.world.day
            || !valid_session(&restored.session_id)
            || world(c.memory)? != w
        {
            return Err("Restored native day/session context changed".into());
        }
        let current = {
            let s = state()?;
            s.pending
                .clone()
                .filter(|v| v.load_id == p.load_id && v.epoch == p.epoch)
                .ok_or("Restore superseded by user/session")?
        };
        if let Some(receipt) = current.receipt.clone() {
            if !receipt_matches(&current, &receipt) {
                return Err("Startup save receipt superseded".into());
            }
            let check = || {
                let s = state()?;
                match &s.pending {
                    Some(v)
                        if v.load_id == p.load_id
                            && v.epoch == p.epoch
                            && v.revision == receipt.revision
                            && v.expires > Instant::now() =>
                    {
                        Ok(())
                    }
                    _ => Err("Deferred restore superseded".into()),
                }
            };
            check()?;
            let locked = LockedSave::open(Path::new(&receipt.identity.absolute_path))?;
            if locked.identity != receipt.identity {
                return Err("Startup file changed before restored binding".into());
            }
            if c.store.read(&p.source, p.world.day)?.as_ref() != Some(&p.snapshot) {
                return Err("Source sidecar changed before restored binding".into());
            }
            let value = Sidecar {
                schema: 1,
                identity: receipt.identity,
                day: receipt.day,
                session_id: session(p.epoch),
                save_id: receipt.save_id,
                snapshot: restored.snapshot.clone(),
                provenance: Some(Provenance {
                    kind: "validated-startup-restore".into(),
                    source_identity: p.source.clone(),
                    source_load_id: p.load_id,
                    source_day: p.world.day,
                    source_session_id: session(p.epoch),
                    native_restore_session: restored.session_id,
                }),
            };
            let path = c.store.write(&value, check)?;
            crate::emit(json!({"event":"sidecar-restored-startup-save","path":path}));
        }
        crate::emit(json!({"event":"sidecar-restored","count":restored.snapshot.armies.len()}));
        Ok(true)
    })();
    let mut s = state()?;
    if s.pending.as_ref().map(|x| (x.load_id, x.epoch)) == Some((p.load_id, p.epoch)) {
        s.pending = None;
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture {
        root: PathBuf,
        save: PathBuf,
        store: Store,
    }
    impl Fixture {
        fn new() -> Self {
            static ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let root = std::env::temp_dir().join(format!(
                "rc-native-saves-{}-{}",
                std::process::id(),
                ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            ));
            fs::create_dir_all(&root).unwrap();
            let save = root.join("campaign.eu4");
            fs::write(&save, b"EU4bin exact test world").unwrap();
            let store = Store {
                directory: root.join("state"),
            };
            Self { root, save, store }
        }
        fn record(&self) -> Sidecar {
            let locked = LockedSave::open(&self.save).unwrap();
            Sidecar {
                schema: 1,
                identity: locked.identity.clone(),
                day: 56680320,
                session_id: "native/test/load/1".into(),
                save_id: 1,
                snapshot: snapshot(),
                provenance: None,
            }
        }
        fn pending(&self) -> Pending {
            let r = self.record();
            Pending {
                load_id: 9,
                epoch: 1,
                world: World {
                    pointer: 0x10000,
                    day: r.day,
                    daily: 0,
                },
                source: r.identity,
                snapshot: r.snapshot,
                expires: Instant::now() + RESTORE_BUDGET,
                receipt: None,
                revision: 3,
                restoring: false,
            }
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
    fn snapshot() -> Snapshot {
        Snapshot {
            version: 1,
            armies: vec![StoredArmy {
                army_id: "28394028793910".into(),
                generation: "0".into(),
                enabled: true,
                center: 159,
                radius: 5,
            }],
        }
    }
    #[test]
    fn exact_decimal_and_bounds() {
        assert!(decimal_id("18446744073709551615").is_ok());
        for bad in ["", "01", "-1", "0x123", "18446744073709551616"] {
            assert!(decimal_id(bad).is_err());
        }
        let mut s = snapshot();
        s.armies.push(s.armies[0].clone());
        assert!(s.validate().is_err());
        s.armies.pop();
        s.armies[0].center = 0;
        assert!(s.validate().is_err());
    }
    #[test]
    fn strict_schema() {
        let raw = serde_json::to_string(&snapshot()).unwrap();
        assert!(serde_json::from_str::<Snapshot>(&raw).is_ok());
        assert!(serde_json::from_str::<Snapshot>(
            &raw.replace("\"version\":1", "\"version\":1,\"version\":1")
        )
        .is_err());
        assert!(serde_json::from_str::<Snapshot>(
            &raw.replace("\"enabled\":true", "\"enabled\":1")
        )
        .is_err());
        assert!(serde_json::from_str::<Snapshot>(
            &raw.replace("\"version\":1", "\"version\":1,\"extra\":0")
        )
        .is_err());
    }
    #[test]
    fn native_round_trip_legacy_format() {
        let f = Fixture::new();
        let before = fs::read(&f.save).unwrap();
        let r = f.record();
        assert!(f.store.read(&r.identity, r.day).unwrap().is_none());
        let path = f.store.write(&r, || Ok(())).unwrap();
        assert!(path.to_string_lossy().ends_with(".runtime.json"));
        assert_eq!(f.store.read(&r.identity, r.day).unwrap(), Some(snapshot()));
        assert_eq!(fs::read(&f.save).unwrap(), before);
        assert!(f.store.read(&r.identity, r.day + 24).is_err());
    }
    #[test]
    fn unrelated_slot_and_content_do_not_restore() {
        let f = Fixture::new();
        let r = f.record();
        f.store.write(&r, || Ok(())).unwrap();
        let other = f.root.join("copy.eu4");
        fs::copy(&f.save, &other).unwrap();
        let l = LockedSave::open(&other).unwrap();
        assert!(f.store.read(&l.identity, r.day).unwrap().is_none());
        drop(l);
        fs::write(&f.save, b"EU4bin changed content").unwrap();
        let l = LockedSave::open(&f.save).unwrap();
        assert!(f.store.read(&l.identity, r.day).unwrap().is_none());
    }
    #[test]
    fn interrupted_atomic_commit_preserves_previous() {
        let f = Fixture::new();
        let r = f.record();
        let path = f.store.write(&r, || Ok(())).unwrap();
        let previous = fs::read(&path).unwrap();
        let mut changed = r.clone();
        changed.snapshot.armies[0].radius = 8;
        assert!(f
            .store
            .write(&changed, || Err("Superseded".into()))
            .is_err());
        assert_eq!(fs::read(path).unwrap(), previous);
        assert!(!fs::read_dir(&f.store.directory).unwrap().any(|p| p
            .unwrap()
            .path()
            .extension()
            .is_some_and(|x| x == "tmp")));
    }
    #[test]
    fn startup_requires_exact_slot_day_epoch_and_lifetime() {
        let f = Fixture::new();
        let mut p = f.pending();
        assert_eq!(
            startup_changed(&p, &p.source, p.world.day, p.epoch).unwrap(),
            false
        );
        let mut changed = p.source.clone();
        changed.sha256 = "a".repeat(64);
        assert!(startup_changed(&p, &changed, p.world.day, p.epoch).unwrap());
        assert!(startup_changed(&p, &changed, p.world.day + 24, p.epoch).is_err());
        assert!(startup_changed(&p, &changed, p.world.day, p.epoch + 1).is_err());
        changed.absolute_path.push_str(".other");
        assert!(startup_changed(&p, &changed, p.world.day, p.epoch).is_err());
        p.expires = Instant::now() - Duration::from_secs(1);
        assert!(startup_changed(&p, &p.source, p.world.day, p.epoch).is_err());
    }
    #[test]
    fn deferred_receipt_rejected_after_intervening_save() {
        let f = Fixture::new();
        let mut p = f.pending();
        let r = Receipt {
            identity: p.source.clone(),
            save_id: 10,
            epoch: p.epoch,
            day: p.world.day,
            revision: p.revision,
        };
        assert!(receipt_matches(&p, &r));
        p.revision += 1;
        assert!(!receipt_matches(&p, &r));
        p.revision -= 1;
        p.epoch += 1;
        assert!(!receipt_matches(&p, &r));
    }
    #[test]
    fn restored_roster_must_be_subset_without_setting_changes() {
        let s = snapshot();
        assert!(restored_subset(&s, &s).is_ok());
        assert!(restored_subset(&s, &Snapshot::empty()).is_ok());
        let mut changed = s.clone();
        changed.armies[0].radius += 1;
        assert!(restored_subset(&s, &changed).is_err());
        changed = s.clone();
        changed.armies[0].army_id = "42".into();
        assert!(restored_subset(&s, &changed).is_err());
    }
    #[test]
    fn explicit_startup_provenance_roundtrip() {
        let f = Fixture::new();
        let old = f.record();
        f.store.write(&old, || Ok(())).unwrap();
        fs::write(&f.save, b"EU4bin startup metadata changed").unwrap();
        let mut new = f.record();
        new.provenance = Some(Provenance {
            kind: "validated-startup-restore".into(),
            source_identity: old.identity.clone(),
            source_load_id: 9,
            source_day: old.day,
            source_session_id: old.session_id.clone(),
            native_restore_session: "runtime/load/1".into(),
        });
        let path = f.store.write(&new, || Ok(())).unwrap();
        assert_eq!(
            f.store.read(&new.identity, new.day).unwrap(),
            Some(snapshot())
        );
        assert_eq!(
            f.store.read(&old.identity, old.day).unwrap(),
            Some(snapshot())
        );
        new.provenance.as_mut().unwrap().kind = "pretend-native-freeze".into();
        fs::write(path, serde_json::to_vec(&new).unwrap()).unwrap();
        assert!(f.store.read(&new.identity, new.day).is_err());
    }
    #[cfg(windows)]
    #[test]
    fn locked_save_denies_write_and_delete() {
        let f = Fixture::new();
        let lock = LockedSave::open(&f.save).unwrap();
        assert!(fs::write(&f.save, b"overwrite").is_err());
        assert!(fs::remove_file(&f.save).is_err());
        drop(lock);
        assert!(fs::write(&f.save, b"after close").is_ok());
    }
    #[test]
    fn callback_nested_records_preserve_slot_identity() {
        push(11, Record::Ignored);
        push(22, Record::Ignored);
        assert!(pop(22).is_ok());
        assert!(pop(11).is_ok());
        assert!(pop(99).is_err());
    }
    #[test]
    fn callback_panic_leaves_balanced_ignored_record() {
        let mut h = HookFrame {
            args: [0; 12],
            result: 0,
            return_address: 0,
            slot: 31,
            fault: 0,
        };
        before(&mut h, |_| panic!("contained fixture panic"));
        assert!(matches!(pop(31).unwrap(), Record::Ignored));
    }
    #[test]
    fn native_exception_cleans_load_lock_without_proof_callback() {
        let f = Fixture::new();
        let locked = LockedSave::open(&f.save).unwrap();
        push(
            42,
            Record::Load(LoadTxn {
                id: 1,
                epoch: 1,
                world: 0,
                success: 0,
                locked: Some(locked),
                error: None,
            }),
        );
        let mut frame = HookFrame {
            args: [0; 12],
            result: usize::MAX,
            return_address: 0,
            slot: 42,
            fault: 1,
        };
        after(&mut frame, |_, _| {
            panic!("Fault must not invoke proof callback")
        });
        assert!(fs::write(&f.save, b"file lock released after native unwind").is_ok());
        assert!(pop(42).is_err());
    }
    #[test]
    fn restore_callback_panic_returns_normal_failure() {
        fn fail(_: &Snapshot) -> Result<RestoreReport> {
            panic!("restore fixture panic")
        }
        assert_eq!(
            invoke_restore(fail, &snapshot()).unwrap_err(),
            "Panic contained in native task restoration"
        );
    }
    #[test]
    fn loader_depth_survives_entry_errors_nested_load_and_exit_fault() {
        assert!(!load_in_progress());
        let mut outer = HookFrame {
            args: [0; 12],
            result: 0,
            return_address: 0,
            slot: 71,
            fault: 0,
        };
        let mut inner = HookFrame {
            args: [0; 12],
            result: usize::MAX,
            return_address: 0,
            slot: 72,
            fault: 1,
        };
        // Context is deliberately absent: before() records its error, but the
        // native loader still runs and must keep all runtime pumps excluded.
        load_before(&mut outer);
        assert!(load_in_progress());
        load_before(&mut inner);
        assert_eq!(LOAD_DEPTH.load(std::sync::atomic::Ordering::SeqCst), 2);
        load_after(&mut inner);
        assert!(load_in_progress());
        load_after(&mut outer);
        assert!(!load_in_progress());
        LOAD_DEPTH.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let panic = std::panic::catch_unwind(|| {
            let _exit = LoadExit;
            panic!("exit fixture panic")
        });
        assert!(panic.is_err());
        assert!(!load_in_progress());
    }
}
