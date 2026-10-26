//! Native UI and map-preview ownership. All public mutating methods run on the
//! established game UI thread, after original manager/panel work and outside
//! daily updates. Parent owns the manager/panel hooks and final hook disable.
//! ABI evidence: docs/native-{ui,settings,range-preview}-findings.txt.
//! No hooks below forward native calls through Rust: hooks::observe uses the
//! parent's SEH-safe scalar forwarder, with exact recovered argument counts.
use crate::{hooks::HookFrame, memory::Memory, Result};
use serde::Serialize;
use serde_json::json;
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet, VecDeque},
    sync::{Mutex, OnceLock},
};

const MAX_RADIUS: u32 = 1_000_000;
const BUTTON_VT: usize = 0x1d58218;
const SIGNAL_VT: usize = 0x1d581f8;
const PANEL_VT: usize = 0x1d87088;
const ROOT_VT: usize = 0x1d926b0;
const ROOT_GUI_VT: usize = 0x1d929d0;
const NAMES: [&[u8]; 5] = [
    b"regional_combat_button\0",
    b"rc_settings_minus\0",
    b"rc_settings_plus\0",
    b"rc_settings_apply\0",
    b"rc_settings_cancel\0",
];

#[link(name = "user32")]
extern "system" {
    fn GetKeyState(key: i32) -> i16;
}
#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentThreadId() -> u32;
}
fn thread_id() -> u32 {
    unsafe { GetCurrentThreadId() }
}
fn lock<T>(m: &Mutex<T>) -> Result<std::sync::MutexGuard<'_, T>> {
    m.lock()
        .map_err(|_| "UI mutex poisoned; DLL must remain loaded".into())
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PreviewIntent {
    pub army: usize,
    pub army_id: u64,
    pub center_province_id: i32,
    pub radius: u32,
    pub draft: bool,
}
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "event", rename_all = "kebab-case")]
pub enum UiEvent {
    PreviewRequest {
        revision: u64,
        intent: Option<PreviewIntent>,
    },
    ConfigurationChanged {
        army: usize,
        army_id: u64,
        enabled: bool,
        radius: u32,
        center_province_id: Option<i32>,
        reason: String,
    },
    SettingsCancelled {
        army_id: u64,
        reason: String,
    },
    SelectionChanged {
        army: usize,
        army_id: u64,
    },
}
#[derive(Clone, Debug, Serialize)]
pub struct Configuration {
    pub enabled: bool,
    pub radius: u32,
    pub center_province_id: Option<i32>,
}
impl Default for Configuration {
    fn default() -> Self {
        Self {
            enabled: false,
            radius: 5,
            center_province_id: None,
        }
    }
}
/// Already encoded bytes for the game's active font/plugin. No assumption that
/// native text is UTF-8. The parent converts Chinese labels using plugin evidence.
/// Each value MUST fit MSVC short-string storage (15 bytes, excluding NUL).
#[derive(Clone, Debug)]
pub struct UiLabels {
    pub title: Vec<u8>,
    pub radius_prefix: Vec<u8>,
}
impl Default for UiLabels {
    fn default() -> Self {
        Self {
            title: b"RC Settings".to_vec(),
            radius_prefix: b"R ".to_vec(),
        }
    }
}
impl UiLabels {
    fn validate(&self) -> Result<()> {
        if self.title.len() > 15
            || self.radius_prefix.len() + 7 > 15
            || self.title.contains(&0)
            || self.radius_prefix.contains(&0)
        {
            return Err("UI labels exceed verified 15-byte short-string ABI".into());
        }
        Ok(())
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
struct Unit {
    army: usize,
    id: u64,
    province: i32,
}
#[derive(Clone)]
struct Draft {
    unit: Unit,
    radius: u32,
    center: i32,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Action {
    Toggle,
    Open,
    Minus,
    Plus,
    Apply,
    Cancel,
}
struct Queued {
    generation: u64,
    unit: Unit,
    action: Action,
    step: u32,
}
struct Control {
    button: usize,
    signal: usize,
    wrapper: Box<[usize; 15]>,
    linked: bool,
    old_right: u8,
}
struct Binding {
    panel: usize,
    root: usize,
    generation: u64,
    controls: Vec<Control>,
    texts: [usize; 2],
    rendered: [Vec<u8>; 2],
    settings_background: usize,
    settings_background_observation: Option<bool>,
    glow: usize,
    glow_show: usize,
    glow_hide: usize,
    glow_observation: Option<GlowObservation>,
    complete: bool,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
struct GlowObservation {
    army_id: Option<u64>,
    desired: bool,
    before_c5: u8,
    after_c5: u8,
    invoked: bool,
}
fn changed_glow(previous: &mut Option<GlowObservation>, current: GlowObservation) -> bool {
    if previous.as_ref() == Some(&current) {
        false
    } else {
        *previous = Some(current);
        true
    }
}
struct NativeState {
    binding: Option<Binding>,
    retired: Vec<Binding>,
    queue: VecDeque<Queued>,
    fatal: Option<String>,
    next_generation: u64,
}
impl Default for NativeState {
    fn default() -> Self {
        Self {
            binding: None,
            retired: vec![],
            queue: VecDeque::new(),
            fatal: None,
            next_generation: 1,
        }
    }
}
static MEM: OnceLock<Memory> = OnceLock::new();
static TOOLTIP: OnceLock<(Vec<u8>, Vec<u8>)> = OnceLock::new();
static NATIVE: OnceLock<Mutex<NativeState>> = OnceLock::new();
fn native() -> &'static Mutex<NativeState> {
    NATIVE.get_or_init(|| Mutex::new(NativeState::default()))
}
fn memory() -> Result<Memory> {
    MEM.get().copied().ok_or_else(|| "UI not installed".into())
}
fn report_error(where_: &str, error: String) {
    crate::emit(json!({"source":"native-ui","event":"error","where":where_,"error":error}));
}

// The panel's native tooltip dispatcher constructs the caller-owned aggregate:
// primary MSVC string at +0, delayed string at +32, followed by native flags.
// Append copies our borrowed encoded bytes using the game's own allocator.
// Only fill its empty result for our bound button, never replace other tooltips.
extern "C" fn tooltip_after(frame: *mut HookFrame) {
    guarded("tooltip", || {
        let frame = unsafe { &*frame };
        if frame.fault != 0 || frame.result != frame.args[1] {
            return Ok(());
        }
        let m = memory()?;
        {
            // Native callbacks can occur inside GUI work; do not reenter a lock.
            let Ok(n) = native().try_lock() else {
                return Ok(());
            };
            let Some(b) = n.binding.as_ref() else {
                return Ok(());
            };
            if n.fatal.is_some()
                || !b.complete
                || frame.args[0] != b.panel
                || frame.args[2] != b.controls[0].button
                || !visible(m, b)?
                || selected(m, b.panel)?.is_none()
            {
                return Ok(());
            }
        }
        if thread_id() != lock(preview())?.thread {
            return Err("Tooltip thread changed".into());
        }
        let output = frame.args[1];
        m.readable(output, 64)?;
        for offset in [0, 32] {
            if m.u64(output + offset + 16)? != 0 || m.u64(output + offset + 24)? != 15 {
                return Err("Custom tooltip output was not an empty native string".into());
            }
        }
        let (delayed, body) = TOOLTIP.get().ok_or("Tooltip text missing")?;
        for (offset, bytes) in [(0, body), (32, delayed)] {
            if bytes.is_empty() {
                continue;
            }
            m.call(
                m.at(0x932f0),
                &[output + offset, bytes.as_ptr() as usize, bytes.len()],
            )?;
            let string = output + offset;
            let length = m.u64(string + 16)? as usize;
            let capacity = m.u64(string + 24)? as usize;
            if length != bytes.len() || capacity < length {
                return Err("Native tooltip text length mismatch".into());
            }
            let data = if capacity <= 15 {
                string
            } else {
                m.ptr(string)?
            };
            if m.bytes(data, length)? != *bytes {
                return Err("Native tooltip text copy mismatch".into());
            }
        }
        // Log once, so hovering does not create per-frame I/O.
        static VERIFIED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        if !VERIFIED.swap(true, std::sync::atomic::Ordering::Relaxed) {
            crate::emit(
                json!({"event":"ui-tooltip-verified","body_bytes":body.len(),"delayed_bytes":delayed.len()}),
            );
        }
        Ok(())
    });
}
fn guarded(where_: &str, f: impl FnOnce() -> Result<()> + std::panic::UnwindSafe) {
    match std::panic::catch_unwind(f) {
        Ok(Ok(())) => {}
        Ok(Err(e)) => report_error(where_, e),
        Err(_) => report_error(
            where_,
            "Rust callback panicked; native forwarding remains owned by shim".into(),
        ),
    }
}
fn virtual_target(m: Memory, object: usize, slot: usize) -> Result<usize> {
    m.ptr(m.ptr(object)? + slot)
}
fn lookup(m: Memory, root: usize, slot: usize, name: &[u8]) -> Result<usize> {
    m.call(
        virtual_target(m, root, slot)?,
        &[root, name.as_ptr() as usize],
    )
}
fn text_bytes(m: Memory, object: usize) -> Result<Vec<u8>> {
    let length = m.u64(object + 16)? as usize;
    let capacity = m.u64(object + 24)? as usize;
    if length > 128 || capacity < length {
        return Err("Invalid native string".into());
    }
    if length == 0 {
        return Ok(vec![]);
    }
    m.bytes(
        if capacity <= 15 {
            object
        } else {
            m.ptr(object)?
        },
        length,
    )
}
fn short_text(m: Memory, object: usize, bytes: &[u8]) -> Result<()> {
    if bytes.len() > 15 || bytes.contains(&0) {
        return Err("Unsupported non-SSO text".into());
    }
    // Native move consumes source; it never frees the inline bytes or Rust heap.
    let mut string = [0u64; 4];
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), string.as_mut_ptr() as *mut u8, bytes.len());
    }
    string[2] = bytes.len() as u64;
    string[3] = 15;
    m.call(m.at(0x152ae10), &[object, string.as_mut_ptr() as usize, 0])?;
    if string[2] != 0 {
        return Err("Native text move did not consume SSO source".into());
    }
    Ok(())
}
fn selected(m: Memory, panel: usize) -> Result<Option<Unit>> {
    let army = m.ptr(panel + 0x40)?;
    if army == 0 {
        return Ok(None);
    }
    // The single-unit resource is also used by fleets. The automation contract
    // and army+E8 layout are verified only for this land-unit class.
    if m.ptr(army)? != m.at(0x1c42540) {
        return Ok(None);
    }
    let province = m.ptr(army + 0xe8)?;
    if province == 0 {
        return Ok(None);
    }
    let id = m.i32(province + 0x20)?;
    if !(1..=50000).contains(&id) {
        return Err("Selected army province outside bound".into());
    }
    Ok(Some(Unit {
        army,
        id: m.u64(army + 0x20)?,
        province: id,
    }))
}
fn visible(m: Memory, b: &Binding) -> Result<bool> {
    if m.ptr(b.panel)? != m.at(PANEL_VT)
        || m.ptr(b.panel + 0x38)? != b.root
        || m.ptr(b.root)? != m.at(ROOT_VT)
        || m.ptr(b.root + 0x30)? != m.at(ROOT_GUI_VT)
    {
        return Err("Army panel lifetime/visibility ABI changed".into());
    }
    match m.u8(b.root + 0xf5)? {
        0 => Ok(false),
        1 => Ok(true),
        _ => Err("Invalid root visibility byte".into()),
    }
}
fn button_call(m: Memory, c: &Control, slot: usize, rva: usize, byte: Option<u8>) -> Result<()> {
    if m.ptr(c.button)? != m.at(BUTTON_VT) || virtual_target(m, c.button, slot)? != m.at(rva) {
        return Err("Button ABI mismatch".into());
    }
    let mut args = vec![c.button];
    if let Some(v) = byte {
        args.push(v as usize);
    }
    m.call(m.at(rva), &args)?;
    Ok(())
}
fn linked(m: Memory, c: &Control) -> Result<bool> {
    let wrapper = c.wrapper.as_ptr() as usize;
    let mut node = m.ptr(c.signal + 8)?;
    for _ in 0..512 {
        if node == 0 {
            return Ok(false);
        }
        if m.ptr(node)? == wrapper {
            return Ok(true);
        }
        node = m.ptr(node + 0x10)?;
    }
    Err("Signal listener traversal exceeded bound".into())
}
fn detach_binding(m: Memory, n: &mut NativeState) -> Result<()> {
    let Some(b) = n.binding.as_mut() else {
        return Ok(());
    };
    for c in &b.controls {
        if c.linked && (m.ptr(c.signal)? != m.at(SIGNAL_VT) || m.u8(c.signal + 0x1c)? != 0) {
            return Err("Cannot unsubscribe a changed/dispatching signal".into());
        }
    }
    for c in &mut b.controls {
        if c.linked {
            m.call(m.at(0xfbe370), &[c.signal, c.wrapper.as_ptr() as usize])?;
            if linked(m, c)? {
                return Err("UI observer remains subscribed".into());
            }
            c.linked = false;
        }
    }
    if let Some(c) = b.controls.first() {
        button_call(m, c, 0x170, 0x1593860, Some(c.old_right))?;
    }
    n.queue.clear();
    if let Some(b) = n.binding.take() {
        n.retired.push(b);
    }
    Ok(())
}
fn retire_matching(panel: Option<usize>, button: Option<usize>) -> Result<()> {
    let m = memory()?;
    let mut n = lock(native())?;
    let matches = n
        .binding
        .as_ref()
        .map(|b| {
            panel == Some(b.panel)
                || button
                    .map(|p| b.controls.iter().any(|c| c.button == p))
                    .unwrap_or(false)
        })
        .unwrap_or(false);
    if matches {
        if let Err(e) = detach_binding(m, &mut n) {
            n.fatal = Some(e.clone());
            return Err(e);
        }
    }
    Ok(())
}
extern "C" fn panel_destroy(frame: *mut HookFrame) {
    guarded("panel-destroy", || {
        retire_matching(Some(unsafe { (*frame).args[0] }), None)
    });
}
extern "C" fn button_destroy(frame: *mut HookFrame) {
    guarded("button-destroy", || {
        retire_matching(None, Some(unsafe { (*frame).args[0] }))
    });
}
extern "C" fn panel_recreate(frame: *mut HookFrame) {
    guarded("panel-recreate", || {
        retire_matching(
            Some(
                unsafe { (*frame).args[0] }
                    .checked_sub(0x10)
                    .ok_or("Recreate this underflow")?,
            ),
            None,
        )
    });
}
fn step(shift: bool, ctrl: bool) -> u32 {
    if ctrl {
        10
    } else if shift {
        5
    } else {
        1
    }
}
fn enqueue_click(context: usize, button: usize, right: bool, event: usize) -> Result<()> {
    let m = memory()?;
    let mut n = lock(native())?;
    let Some(b) = n.binding.as_ref() else {
        return Ok(());
    };
    if !b.complete || n.fatal.is_some() {
        return Ok(());
    }
    let Some(index) = b
        .controls
        .iter()
        .position(|c| c.linked && c.wrapper.as_ptr() as usize == context && c.button == button)
    else {
        return Ok(());
    };
    if right && index != 0 {
        return Ok(());
    }
    let Some(unit) = selected(m, b.panel)? else {
        return Ok(());
    };
    let generation = b.generation;
    let action = if right {
        Action::Open
    } else {
        [
            Action::Toggle,
            Action::Minus,
            Action::Plus,
            Action::Apply,
            Action::Cancel,
        ][index]
    };
    let amount = unsafe { step(GetKeyState(0x10) < 0, GetKeyState(0x11) < 0) };
    if event != 0 {
        m.write(event + 0x10, &[1])?;
    }
    if n.queue.len() < 32 {
        n.queue.push_back(Queued {
            generation,
            unit,
            action,
            step: amount,
        });
    }
    Ok(())
}
extern "system" fn left_callback(context: usize, event: usize) {
    guarded("left-click", || {
        if event == 0 {
            return Ok(());
        }
        enqueue_click(context, memory()?.ptr(event)?, false, event)
    });
}
extern "system" fn right_callback(context: usize, button: usize) {
    guarded("right-click", || enqueue_click(context, button, true, 0));
}

#[derive(Clone)]
struct Scope {
    center: i32,
    radius: u32,
    ids: BTreeSet<i32>,
}
#[derive(Default)]
struct Preview {
    scope: Option<Scope>,
    saved: Option<(usize, i32)>,
    ticket: Option<Ticket>,
    thread: u32,
    fatal: Option<String>,
}
#[derive(Clone, Default)]
struct Ticket {
    mode: i32,
    validated: bool,
    rendered: bool,
    applied: bool,
    error: Option<String>,
}
#[derive(Clone, Copy)]
struct Fill {
    data: usize,
    capacity: usize,
    mode: i32,
    option: u32,
}
static PREVIEW: OnceLock<Mutex<Preview>> = OnceLock::new();
fn preview() -> &'static Mutex<Preview> {
    PREVIEW.get_or_init(|| Mutex::new(Preview::default()))
}
thread_local! { static FILLS: RefCell<Vec<Option<Fill>>> = const { RefCell::new(Vec::new()) }; }
extern "C" fn fill_before(frame: *mut HookFrame) {
    guarded("fill-before", || {
        let result = (|| -> Result<Fill> {
            let m = memory()?;
            let a = unsafe { &(*frame).args };
            let d0 = m.i32(a[0] + 8)?;
            let d1 = m.i32(a[0] + 12)?;
            let capacity = (d0 as i64) * (d1 as i64);
            if d0 <= 0 || d1 <= 0 || capacity > 1_000_000 {
                return Err("Color capacity invalid".into());
            }
            Ok(Fill {
                data: m.ptr(a[0])?,
                capacity: capacity as usize,
                mode: a[1] as i32,
                option: a[2] as u32,
            })
        })();
        FILLS.with(|s| s.borrow_mut().push(result.ok()));
        Ok(())
    });
}
fn render_fault(stage: &str) -> Result<()> {
    let mut p = lock(preview())?;
    let message = format!("Native {stage} unwound exceptionally");
    if let Some(t) = p.ticket.as_mut() {
        t.error = Some(message.clone());
    }
    p.fatal = Some(message);
    Ok(())
}
extern "C" fn fill_after(frame: *mut HookFrame) {
    guarded("fill-after", || {
        FILLS.with(|s| {
            s.borrow_mut().pop();
        });
        if unsafe { (*frame).fault } != 0 {
            render_fault("color fill")?;
        }
        Ok(())
    });
}
extern "C" fn secondary_after(frame: *mut HookFrame) {
    guarded("secondary-colors", || {
        if unsafe { (*frame).fault } != 0 {
            return render_fault("secondary color generation");
        }
        let m = memory()?;
        let mut p = lock(preview())?;
        if p.scope.is_none() && p.ticket.is_none() {
            return Ok(());
        }
        let result = (|| -> Result<()> {
            let a = unsafe { &(*frame).args };
            let fill = FILLS
                .with(|s| s.borrow().last().copied().flatten())
                .ok_or("Missing parent color fill")?;
            if fill.option != a[1] as u32 || fill.data.checked_add(fill.capacity * 4) != Some(a[0])
            {
                return Err("Secondary buffer mismatch".into());
            }
            let map = m.ptr(m.at(0x233fed8))?;
            let first = m.ptr(map + 0x6f0)?;
            let end = m.ptr(map + 0x6f8)?;
            let bytes = end.checked_sub(first).ok_or("Province vector reversed")?;
            if first == 0
                || bytes == 0
                || bytes % 0x2e10 != 0
                || bytes / 0x2e10 > 50000
                || bytes / 0x2e10 > fill.capacity
            {
                return Err("Province vector exceeds color capacity".into());
            }
            m.readable(a[0], fill.capacity * 4)?;
            if thread_id() != p.thread {
                return Err("Preview render thread changed".into());
            }
            if let Some(t) = p.ticket.as_mut() {
                if t.mode == fill.mode {
                    t.validated = true;
                }
            }
            if fill.mode != 12 || fill.option != 26 {
                return Ok(());
            }
            let Some(scope) = p.scope.as_ref() else {
                return Ok(());
            };
            if p.saved.map(|s| s.0) != Some(manager(m)?) {
                return Err("Manager changed during preview render".into());
            }
            let mut remaining = scope.ids.clone();
            let mut plan = Vec::new();
            for i in 0..bytes / 0x2e10 {
                let id = m.i32(first + i * 0x2e10 + 0x20)?;
                if remaining.remove(&id) {
                    plan.push((a[0] + i * 4, id));
                }
            }
            if !remaining.is_empty() {
                return Err("Preview province absent from vector".into());
            }
            for (address, id) in plan {
                m.write(
                    address,
                    if id == scope.center {
                        &[0, 200, 255, 255]
                    } else {
                        &[255, 75, 20, 255]
                    },
                )?;
            }
            if let Some(t) = p.ticket.as_mut() {
                t.applied = true;
            }
            Ok(())
        })();
        if let Err(e) = &result {
            if let Some(t) = p.ticket.as_mut() {
                t.error = Some(e.clone());
            }
            p.fatal = Some(e.clone());
        }
        result
    });
}
extern "C" fn renderer_after(frame: *mut HookFrame) {
    guarded("renderer-completed", || {
        if unsafe { (*frame).fault } != 0 {
            return render_fault("renderer");
        }
        let mut p = lock(preview())?;
        let same_thread = thread_id() == p.thread;
        if let Some(t) = p.ticket.as_mut() {
            if same_thread && t.mode == unsafe { (*frame).args[1] } as i32 {
                t.rendered = true;
            }
        }
        Ok(())
    });
}
fn manager(m: Memory) -> Result<usize> {
    let world = m.ptr(m.at(0x233fe78))?;
    let object = m.ptr(world + 0x1e00)?;
    if m.ptr(object)? != m.at(0x1cb8460) || virtual_target(m, object, 0xc8)? != m.at(0x821ff0) {
        return Err("Map manager ABI mismatch".into());
    }
    Ok(object)
}
fn refresh(m: Memory, manager: usize, mode: i32, require_color: bool) -> Result<()> {
    {
        let mut p = lock(preview())?;
        if thread_id() != p.thread {
            return Err("Refresh outside UI thread".into());
        }
        p.ticket = Some(Ticket {
            mode,
            ..Default::default()
        });
    }
    let call = m.call(m.at(0x821ff0), &[manager, mode as usize, 0, 1]);
    let t = lock(preview())?
        .ticket
        .take()
        .ok_or("Missing refresh proof")?;
    call?;
    if m.i32(manager + 0x2c)? != mode
        || !t.validated
        || !t.rendered
        || (require_color && !t.applied)
        || t.error.is_some()
    {
        return Err(format!(
            "Unconfirmed native map refresh: validated={} rendered={} applied={} error={:?}",
            t.validated, t.rendered, t.applied, t.error
        ));
    }
    Ok(())
}
fn restore(m: Memory) -> Result<()> {
    let saved = {
        let mut p = lock(preview())?;
        p.scope = None;
        p.saved
    };
    if let Some((object, mode)) = saved {
        if manager(m)? != object {
            return Err("Manager changed before restoration".into());
        }
        refresh(m, object, mode, false)?;
        let mut p = lock(preview())?;
        p.saved = None;
        p.fatal = None;
        crate::emit(json!({"source":"native-ui","event":"restored","mode":mode,"confirmed":true}));
    }
    Ok(())
}

#[derive(Debug, Serialize)]
pub struct CleanupProof {
    pub stopped: bool,
    pub remaining_bindings: usize,
    pub map_restored: bool,
}
pub struct Ui {
    memory: Memory,
    thread: Option<u32>,
    configs: BTreeMap<u64, Configuration>,
    selected: Option<Unit>,
    draft: Option<Draft>,
    revision: u64,
    intent: Option<PreviewIntent>,
    events: Vec<UiEvent>,
    labels: UiLabels,
    stopped: bool,
}
impl Ui {
    /// Registers hooks only. Parent enables every registered hook atomically after
    /// all modules are initialized; on any failure the DLL must remain loaded
    /// until parent removes all hooks. Never Drop a live instance to unload code.
    pub fn install(memory: Memory) -> Result<Self> {
        Self::install_with_labels(memory, UiLabels::default())
    }
    pub fn install_with_labels(memory: Memory, labels: UiLabels) -> Result<Self> {
        labels.validate()?;
        TOOLTIP
            .set(crate::localization::tooltip()?)
            .map_err(|_| "Tooltip already initialized")?;
        if MEM.set(memory).is_err() {
            return Err("UI already installed in this DLL lifetime".into());
        }
        for (rva, prefix) in [
            (0x1453b70, "48 89 5c 24 08 48 89 74 24 10 55 57 41 54 41 56"),
            (0x932f0, "48 89 5c 24 18 55 56 57 41 55 41 56 48 83 ec 20"),
            (0x144f560, "48 89 5c 24 08 48 89 74 24 10 48 89 7c 24 18 41"),
            (0x1450580, "40 53 48 83 ec 40 48 8b d9 48 8b 05 e8 f8 ee 00"),
            (0x10b5670, "48 89 5c 24 08 57 48 83 ec 20 8b da 48 8b f9 e8"),
            (0x12fd9b0, "48 89 5c 24 08 48 89 6c 24 18 56 57 41 54 41 56"),
            (0x12fdcb0, "48 8b c4 89 50 10 55 53 56 57 41 54 41 55 41 56"),
            (0x10a8c30, "48 89 5c 24 08 48 89 6c 24 10 48 89 74 24 18 48"),
            (0x821ff0, "48 89 5c 24 08 48 89 6c 24 10 48 89 74 24 18 48"),
            (0xfbe3f0, "48 89 5c 24 08 48 89 74 24 10 57 48 83 ec 20 80"),
            (0xfbe370, "40 53 48 83 ec 20 48 8b d9 48 8b 49 08 48 85 c9"),
            (0x152ae10, "48 89 5c 24 08 48 89 6c 24 10 48 89 74 24 18 57"),
        ] {
            memory.check(rva, prefix)?;
        }
        // Scalar deleting destructors: (this,flags)->this. Evidence:
        // work/native-ui/pseudocode5.txt (144F560 uint32 flags),
        // work/native-settings/pseudocode-button-abi.txt (10B5670 flags),
        // work/native-ui/pseudocode3.txt (1450580 this->u64).
        crate::hooks::observe(memory.at(0x144f560), 2, Some(panel_destroy), None)?;
        crate::hooks::observe(memory.at(0x10b5670), 2, Some(button_destroy), None)?;
        crate::hooks::observe(memory.at(0x1450580), 1, Some(panel_recreate), None)?;
        crate::hooks::observe(memory.at(0x1453b70), 3, None, Some(tooltip_after))?;
        // Color fill and renderer:(this,int32,uint32)->void; secondary:(ptr,uint32)->void.
        // work/native-range/pseudocode6.txt / pseudocode5.txt / pseudocode7.txt.
        crate::hooks::observe(memory.at(0x12fd9b0), 3, Some(fill_before), Some(fill_after))?;
        crate::hooks::observe(memory.at(0x12fdcb0), 2, None, Some(secondary_after))?;
        crate::hooks::observe(memory.at(0x10a8c30), 3, None, Some(renderer_after))?;
        Ok(Self {
            memory,
            thread: None,
            configs: BTreeMap::new(),
            selected: None,
            draft: None,
            revision: 0,
            intent: None,
            events: vec![],
            labels,
            stopped: false,
        })
    }
    fn ready(&mut self) -> Result<bool> {
        if self.stopped {
            return Err("UI disposed".into());
        }
        let world = self.memory.ptr(self.memory.at(0x233fe78))?;
        if world == 0 || self.memory.u8(world + 0x1e10)? != 0 {
            return Ok(false);
        }
        let thread = thread_id();
        if let Some(old) = self.thread {
            if old != thread {
                return Err("UI thread changed".into());
            }
        } else {
            self.thread = Some(thread);
            lock(preview())?.thread = thread;
        }
        if let Some(e) = &lock(native())?.fatal {
            return Err(format!("Native UI lifetime failure: {e}"));
        }
        Ok(true)
    }
    fn event(&mut self, e: UiEvent) {
        crate::emit(
            serde_json::to_value(&e)
                .unwrap_or_else(|_| json!({"event":"ui-event-serialization-error"})),
        );
        self.events.push(e);
    }
    pub fn take_events(&mut self) -> Vec<UiEvent> {
        std::mem::take(&mut self.events)
    }
    pub fn current_intent(&self) -> (u64, Option<PreviewIntent>) {
        (self.revision, self.intent.clone())
    }
    pub fn configuration(&self, army_id: u64) -> Configuration {
        self.configs.get(&army_id).cloned().unwrap_or_default()
    }
    /// Call at the first stable UI point after a load/session boundary, before
    /// importing new configurations. Old identity/configuration never carries
    /// over merely because an army ID or native allocation address was reused.
    pub fn reset_on_ui(&mut self) -> Result<()> {
        if !self.ready()? {
            return Err("World updating; defer UI session reset".into());
        }
        self.cancel("session-reset");
        self.configs.clear();
        self.selected = None;
        self.intent = None;
        self.revision = self.revision.wrapping_add(1);
        lock(native())?.queue.clear();
        let saved = {
            let mut p = lock(preview())?;
            p.scope = None;
            p.saved
        };
        if let Some((old, old_mode)) = saved {
            let current = manager(self.memory)?;
            let current_mode = self.memory.i32(current + 0x2c)?;
            if !(0..=0x4c).contains(&current_mode) {
                return Err("Invalid session map mode".into());
            }
            // Restore the retained preview on the same manager. If a load
            // installed another mode/manager, regenerate that new mode instead
            // of imposing a stale previous-session mode on the new world.
            let target = if current == old && current_mode == 12 {
                old_mode
            } else {
                current_mode
            };
            refresh(self.memory, current, target, false)?;
            let mut p = lock(preview())?;
            p.saved = None;
            p.fatal = None;
        }
        self.paint()?;
        self.event(UiEvent::PreviewRequest {
            revision: self.revision,
            intent: None,
        });
        Ok(())
    }
    pub fn set_configuration(
        &mut self,
        army_id: u64,
        enabled: bool,
        radius: u32,
        center: Option<i32>,
    ) -> Result<()> {
        if radius > MAX_RADIUS
            || center.map(|v| !(1..=50000).contains(&v)).unwrap_or(false)
            || (enabled && center.is_none())
        {
            return Err("Invalid UI configuration".into());
        }
        self.configs.insert(
            army_id,
            Configuration {
                enabled,
                radius,
                center_province_id: center,
            },
        );
        Ok(())
    }
    fn cancel(&mut self, reason: &str) {
        if let Some(d) = self.draft.take() {
            self.event(UiEvent::SettingsCancelled {
                army_id: d.unit.id,
                reason: reason.into(),
            });
        }
    }
    fn bind(&mut self, panel: usize) -> Result<()> {
        let m = self.memory;
        let mut n = lock(native())?;
        if n.binding
            .as_ref()
            .map(|b| b.panel == panel)
            .unwrap_or(false)
        {
            return Ok(());
        }
        if n.binding.is_some() {
            detach_binding(m, &mut n)?;
        }
        if m.ptr(panel)? != m.at(PANEL_VT) {
            return Err("Unexpected army panel vtable".into());
        }
        let root = m.ptr(panel + 0x38)?;
        if root == 0 {
            return Ok(());
        }
        let mut b = Binding {
            panel,
            root,
            generation: n.next_generation,
            controls: vec![],
            texts: [0; 2],
            rendered: [vec![], vec![]],
            settings_background: 0,
            settings_background_observation: None,
            glow: 0,
            glow_show: 0,
            glow_hide: 0,
            glow_observation: None,
            complete: false,
        };
        n.next_generation += 1;
        // The stock dialog uses a GUI button as its background too. It blocks
        // clicks on the map but has no subscribed action, unlike our controls.
        b.settings_background = lookup(m, root, 0x68, b"rc_settings_background\0")?;
        if b.settings_background == 0 || m.ptr(b.settings_background)? != m.at(BUTTON_VT) {
            return Err("Settings background missing/wrong GUI type".into());
        }
        let background_name = m.call(
            virtual_target(m, b.settings_background, 0xa0)?,
            &[b.settings_background],
        )?;
        if text_bytes(m, background_name)? != b"rc_settings_background" {
            return Err("Settings background lookup returned fallback".into());
        }
        for name in NAMES {
            let button = lookup(m, root, 0x68, name)?;
            if button == 0 || m.ptr(button)? != m.at(BUTTON_VT) {
                return Err("Missing custom button".into());
            }
            let name_object = m.call(virtual_target(m, button, 0xa0)?, &[button])?;
            if text_bytes(m, name_object)? != name[..name.len() - 1] {
                return Err("Button lookup returned fallback".into());
            }
            let signal = button + 0xc8;
            if m.ptr(signal)? != m.at(SIGNAL_VT)
                || m.ptr(signal + 0x20)? != 0
                || virtual_target(m, signal, 8)? != m.at(0xfbe3f0)
                || virtual_target(m, signal, 0x10)? != m.at(0xfbe370)
                || virtual_target(m, button, 0x170)? != m.at(0x1593860)
            {
                return Err("Signal ABI mismatch".into());
            }
            let mut wrapper = Box::new([0usize; 15]);
            wrapper[0] = m.at(0x1cb80c8);
            wrapper[1] = wrapper.as_ptr() as usize;
            wrapper[9] = right_callback as *const () as usize;
            wrapper[14] = left_callback as *const () as usize;
            b.controls.push(Control {
                button,
                signal,
                wrapper,
                linked: false,
                old_right: m.u8(button + 0x161)?,
            });
        }
        for (index, name) in [b"rc_settings_title\0".as_slice(), b"rc_settings_radius\0"]
            .iter()
            .enumerate()
        {
            let object = lookup(m, root, 0x98, name)?;
            if object == 0
                || m.ptr(object)? != m.at(0x1d8fd10)
                || m.ptr(object + 0x118)? == 0
                || !text_bytes(m, object + 0x170)?.is_empty()
            {
                return Err("Settings text ABI/fallback mismatch".into());
            }
            b.texts[index] = object;
        }
        if b.texts[0] == b.texts[1] {
            return Err("Shared text fallback".into());
        }
        let reference = lookup(m, root, 0xc8, b"enable_force_march_button_glow\0")?;
        b.glow = lookup(m, root, 0xc8, b"regional_combat_button_glow\0")?;
        if reference == 0
            || b.glow == 0
            || reference == b.glow
            || m.ptr(reference)? != m.ptr(b.glow)?
        {
            return Err("Custom enabled glow missing/wrong icon type".into());
        }
        // Reject the GUI parser's fallback object without guessing an icon-name
        // ABI: only call the exact name getter already verified on guiButton.
        let name_getter = virtual_target(m, b.controls[0].button, 0xa0)?;
        if virtual_target(m, b.glow, 0xa0)? != name_getter {
            return Err("Glow name getter differs from verified common GUI getter".into());
        }
        let glow_name = m.call(name_getter, &[b.glow])?;
        if text_bytes(m, glow_name)? != b"regional_combat_button_glow" {
            return Err("Glow lookup returned fallback".into());
        }
        b.glow_show = virtual_target(m, reference, 0x88)?;
        b.glow_hide = virtual_target(m, reference, 0x90)?;
        visible(m, &b)?;
        // Retain every wrapper BEFORE the first subscribe, including error paths.
        n.binding = Some(b);
        let b = n.binding.as_mut().unwrap();
        for (index, c) in b.controls.iter_mut().enumerate() {
            c.linked = true;
            m.call(m.at(0xfbe3f0), &[c.signal, c.wrapper.as_ptr() as usize])?;
            if !linked(m, c)? {
                return Err("Native subscription missing".into());
            }
            if index == 0 {
                button_call(m, c, 0x170, 0x1593860, Some(1))?;
            }
        }
        b.complete = true;
        Ok(())
    }
    fn paint(&self) -> Result<()> {
        let m = self.memory;
        let mut n = lock(native())?;
        let Some(b) = n.binding.as_mut() else {
            return Ok(());
        };
        let entry_visible = self.selected.is_some() && visible(m, b)?;
        let settings_open = self.draft.is_some() && entry_visible;
        let background_slot = if settings_open { 0x88 } else { 0x90 };
        let background_target = m.at(if settings_open { 0x15aeb30 } else { 0x15aead0 });
        if m.ptr(b.settings_background)? != m.at(BUTTON_VT)
            || virtual_target(m, b.settings_background, background_slot)? != background_target
        {
            return Err("Settings background visibility ABI changed".into());
        }
        if (m.u8(b.settings_background + 0xc5)? != 0) != settings_open {
            m.call(background_target, &[b.settings_background])?;
        }
        let background_visible = m.u8(b.settings_background + 0xc5)? != 0;
        if background_visible != settings_open {
            return Err("Settings background visibility did not apply".into());
        }
        if b.settings_background_observation != Some(background_visible) {
            b.settings_background_observation = Some(background_visible);
            crate::emit(json!({
                "event": "ui-settings-background-state",
                "panel": b.panel,
                "background": b.settings_background,
                "visible": background_visible,
            }));
        }
        if let Some(entry) = b.controls.first() {
            if (m.u8(entry.button + 0xc5)? != 0) != entry_visible {
                button_call(
                    m,
                    entry,
                    if entry_visible { 0x88 } else { 0x90 },
                    if entry_visible { 0x15aeb30 } else { 0x15aead0 },
                    None,
                )?;
            }
        }
        let mut radius = self.labels.radius_prefix.clone();
        if let Some(d) = &self.draft {
            radius.extend_from_slice(d.radius.to_string().as_bytes());
        }
        let desired = if self.draft.is_some() {
            [self.labels.title.clone(), radius]
        } else {
            [vec![], vec![]]
        };
        for (index, bytes) in desired.into_iter().enumerate() {
            if b.rendered[index] != bytes {
                short_text(m, b.texts[index], &bytes)?;
                b.rendered[index] = bytes;
            }
        }
        for (index, c) in b.controls.iter().enumerate().skip(1) {
            let open = self.draft.is_some();
            if (m.u8(c.button + 0xc5)? != 0) != open {
                button_call(
                    m,
                    c,
                    if open { 0x88 } else { 0x90 },
                    if open { 0x15aeb30 } else { 0x15aead0 },
                    None,
                )?;
            }
            if let Some(d) = &self.draft {
                if index <= 2 {
                    button_call(
                        m,
                        c,
                        0x80,
                        0xfaab30,
                        Some(if index == 1 {
                            (d.radius > 0) as u8
                        } else {
                            (d.radius < MAX_RADIUS) as u8
                        }),
                    )?;
                }
            }
        }
        let highlighted = self
            .selected
            .as_ref()
            .map(|u| self.configuration(u.id).enabled)
            .unwrap_or(false)
            && visible(m, b)?;
        let before_c5 = m.u8(b.glow + 0xc5)?;
        let invoked = (before_c5 != 0) != highlighted;
        if invoked {
            let target = if highlighted {
                b.glow_show
            } else {
                b.glow_hide
            };
            if virtual_target(m, b.glow, if highlighted { 0x88 } else { 0x90 })? != target {
                return Err("Glow ABI changed".into());
            }
            m.call(target, &[b.glow])?;
        }
        let observation = GlowObservation {
            army_id: self.selected.as_ref().map(|u| u.id),
            desired: highlighted,
            before_c5,
            after_c5: m.u8(b.glow + 0xc5)?,
            invoked,
        };
        // Log transitions only, including a repeated native-parent visibility
        // reset as one stable observation rather than emitting every frame.
        if changed_glow(&mut b.glow_observation, observation.clone()) {
            crate::emit(json!({
                "event": "ui-glow-state",
                "panel": b.panel,
                "icon": b.glow,
                "vtable_rva": m.ptr(b.glow)?.wrapping_sub(m.base),
                "show_rva": b.glow_show.wrapping_sub(m.base),
                "hide_rva": b.glow_hide.wrapping_sub(m.base),
                "state": observation,
            }));
        }
        Ok(())
    }
    fn apply_action(&mut self, action: Queued) -> Result<()> {
        let Some(unit) = self.selected.clone() else {
            return Ok(());
        };
        if unit.id != action.unit.id || unit.army != action.unit.army {
            return Ok(());
        }
        let mut config = self.configuration(unit.id);
        match action.action {
            Action::Open => {
                self.cancel("reopen");
                self.draft = Some(Draft {
                    unit: unit.clone(),
                    radius: config.radius,
                    center: if config.enabled {
                        config.center_province_id.ok_or("Enabled center missing")?
                    } else {
                        unit.province
                    },
                });
            }
            Action::Toggle => {
                self.cancel("toggle");
                config.enabled = !config.enabled;
                if config.enabled {
                    config.center_province_id = Some(unit.province);
                }
                self.configs.insert(unit.id, config.clone());
                self.config_event(&unit, &config, "toggle");
            }
            Action::Cancel => self.cancel("cancel"),
            Action::Plus | Action::Minus => {
                if let Some(d) = self.draft.as_mut() {
                    d.radius = adjust_radius(d.radius, action.step, action.action == Action::Plus);
                }
            }
            Action::Apply => {
                if let Some(d) = self.draft.take() {
                    config.radius = d.radius;
                    self.configs.insert(unit.id, config.clone());
                    self.config_event(&unit, &config, "apply");
                }
            }
        }
        Ok(())
    }
    fn config_event(&mut self, unit: &Unit, config: &Configuration, reason: &str) {
        self.event(UiEvent::ConfigurationChanged {
            army: unit.army,
            army_id: unit.id,
            enabled: config.enabled,
            radius: config.radius,
            center_province_id: config.center_province_id,
            reason: reason.into(),
        });
    }
    fn reconcile(&mut self, visible: bool) -> Result<()> {
        let next = if visible {
            self.selected.as_ref().and_then(|u| {
                if let Some(d) = &self.draft {
                    Some(PreviewIntent {
                        army: u.army,
                        army_id: u.id,
                        center_province_id: d.center,
                        radius: d.radius,
                        draft: true,
                    })
                } else {
                    let c = self.configuration(u.id);
                    if c.enabled {
                        c.center_province_id.map(|center| PreviewIntent {
                            army: u.army,
                            army_id: u.id,
                            center_province_id: center,
                            radius: c.radius,
                            draft: false,
                        })
                    } else {
                        None
                    }
                }
            })
        } else {
            None
        };
        if self.intent != next {
            self.revision = self.revision.wrapping_add(1);
            self.intent = next;
            // Keep current texture/mode while a new radius's BFS is computed.
            // Only leaving preview restores the saved mode. apply_scope forces
            // a fresh native layer in place, eliminating political-map flashes.
            self.event(UiEvent::PreviewRequest {
                revision: self.revision,
                intent: self.intent.clone(),
            });
        }
        // Invalidate intent before restoration. A failed refresh remains pending
        // and is retried on subsequent stable frames, even if intent stays None.
        if self.intent.is_none() {
            restore(self.memory)?;
        }
        Ok(())
    }
    pub fn on_panel_update(&mut self, panel: usize) -> Result<()> {
        if !self.ready()? {
            return Ok(());
        }
        self.bind(panel)?;
        let (generation, shown) = {
            let n = lock(native())?;
            let Some(b) = n.binding.as_ref() else {
                return Ok(());
            };
            if !b.complete {
                return Err("Partial native UI binding retained for cleanup".into());
            }
            (b.generation, visible(self.memory, b)?)
        };
        if !shown {
            return self.on_manager_frame();
        }
        let selected = selected(self.memory, panel)?;
        if self.selected.as_ref().map(|u| (u.army, u.id))
            != selected.as_ref().map(|u| (u.army, u.id))
        {
            self.cancel("selection-changed");
            lock(native())?.queue.clear();
            if let Some(u) = &selected {
                self.event(UiEvent::SelectionChanged {
                    army: u.army,
                    army_id: u.id,
                });
            }
        }
        self.selected = selected;
        let actions: Vec<_> = lock(native())?.queue.drain(..).collect();
        for action in actions {
            if action.generation == generation {
                self.apply_action(action)?;
            }
        }
        self.paint()?;
        self.reconcile(true)
    }
    pub fn on_manager_frame(&mut self) -> Result<()> {
        if !self.ready()? {
            return Ok(());
        }
        let shown = {
            let n = lock(native())?;
            match &n.binding {
                Some(b) => visible(self.memory, b)?,
                None => false,
            }
        };
        if !shown {
            self.cancel("panel-closed");
            self.selected = None;
            lock(native())?.queue.clear();
            self.paint()?;
            self.reconcile(false)?;
        }
        Ok(())
    }
    pub fn apply_scope(
        &mut self,
        revision: u64,
        army_id: u64,
        center: i32,
        radius: u32,
        ids: Vec<i32>,
    ) -> Result<()> {
        if !self.ready()? {
            return Err("World updating; retry preview on a stable UI frame".into());
        }
        let intent = self.intent.as_ref().ok_or("No active preview intent")?;
        if revision != self.revision
            || army_id != intent.army_id
            || center != intent.center_province_id
            || radius != intent.radius
        {
            return Err("Stale preview scope".into());
        }
        let valid = {
            let n = lock(native())?;
            if let Some(b) = &n.binding {
                visible(self.memory, b)?
                    && selected(self.memory, b.panel)?
                        .map(|u| u.id == army_id && u.army == intent.army)
                        .unwrap_or(false)
            } else {
                false
            }
        };
        if !valid {
            return Err("Preview selection/visibility changed".into());
        }
        let scope = validate_scope(center, radius, ids)?;
        let object = manager(self.memory)?;
        {
            let mut p = lock(preview())?;
            if let Some((old, _)) = p.saved {
                if old != object {
                    return Err("Preview manager changed".into());
                }
            } else {
                let mode = self.memory.i32(object + 0x2c)?;
                if !(0..=0x4c).contains(&mode) {
                    return Err("Invalid original map mode".into());
                }
                p.saved = Some((object, mode));
            }
            p.scope = Some(scope);
        }
        if let Err(e) = refresh(self.memory, object, 12, true) {
            let restored = restore(self.memory);
            return Err(format!("{e}; rollback={restored:?}"));
        }
        if let Some(scope) = lock(preview())?.scope.as_ref() {
            crate::emit(
                json!({"source":"native-ui","event":"preview-applied","revision":revision,"armyId":army_id,"center":scope.center,"radius":scope.radius,"count":scope.ids.len()}),
            );
        }
        Ok(())
    }
    pub fn dispose_on_ui(&mut self) -> Result<CleanupProof> {
        if self.stopped {
            return Ok(CleanupProof {
                stopped: true,
                remaining_bindings: 0,
                map_restored: true,
            });
        }
        if !self.ready()? {
            return Err("Daily update active; defer UI disposal".into());
        }
        restore(self.memory)?;
        self.cancel("dispose");
        self.selected = None;
        self.paint()?;
        let mut n = lock(native())?;
        detach_binding(self.memory, &mut n)?;
        if let Some(e) = &n.fatal {
            return Err(format!("Unconfirmed lifecycle cleanup: {e}"));
        }
        self.stopped = true;
        Ok(CleanupProof {
            stopped: true,
            remaining_bindings: 0,
            map_restored: true,
        })
    }
}
fn adjust_radius(radius: u32, amount: u32, plus: bool) -> u32 {
    if plus {
        radius.saturating_add(amount).min(MAX_RADIUS)
    } else {
        radius.saturating_sub(amount)
    }
}
fn validate_scope(center: i32, radius: u32, ids: Vec<i32>) -> Result<Scope> {
    if radius > MAX_RADIUS
        || !(1..=50000).contains(&center)
        || ids.is_empty()
        || ids.len() > 50000
        || ids.iter().any(|id| !(1..=50000).contains(id))
    {
        return Err("Invalid preview scope bounds".into());
    }
    let ids: BTreeSet<_> = ids.into_iter().collect();
    if !ids.contains(&center) {
        return Err("Scope excludes its center".into());
    }
    Ok(Scope {
        center,
        radius,
        ids,
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn modifier_priority_and_bounds() {
        assert_eq!(step(false, false), 1);
        assert_eq!(step(true, false), 5);
        assert_eq!(step(false, true), 10);
        assert_eq!(step(true, true), 10);
        assert_eq!(adjust_radius(3, 10, false), 0);
        assert_eq!(adjust_radius(MAX_RADIUS - 1, 10, true), MAX_RADIUS);
    }
    #[test]
    fn scope_rejects_corruption_and_missing_center() {
        assert!(validate_scope(149, 5, vec![151]).is_err());
        assert!(validate_scope(149, MAX_RADIUS + 1, vec![149]).is_err());
        let s = validate_scope(149, 0, vec![149, 149]).unwrap();
        assert_eq!(s.ids.len(), 1);
        assert_eq!(s.radius, 0);
    }
    #[test]
    fn encoded_labels_respect_native_ssostring() {
        assert!(UiLabels::default().validate().is_ok());
        assert!(UiLabels {
            title: vec![1; 16],
            radius_prefix: vec![]
        }
        .validate()
        .is_err());
        assert!(UiLabels {
            title: vec![0x10, 0x80, 0x81],
            radius_prefix: vec![0x10; 8]
        }
        .validate()
        .is_ok());
    }
    fn model() -> Ui {
        Ui {
            memory: Memory { base: 0 },
            thread: None,
            configs: BTreeMap::new(),
            selected: Some(Unit {
                army: 0x100,
                id: 19,
                province: 149,
            }),
            draft: None,
            revision: 0,
            intent: None,
            events: vec![],
            labels: UiLabels::default(),
            stopped: false,
        }
    }
    fn action(ui: &mut Ui, action: Action, step: u32) {
        ui.apply_action(Queued {
            generation: 1,
            unit: ui.selected.clone().unwrap(),
            action,
            step,
        })
        .unwrap();
    }
    #[test]
    fn draft_cancel_apply_and_fixed_center() {
        let mut u = model();
        action(&mut u, Action::Open, 1);
        assert_eq!(u.draft.as_ref().unwrap().radius, 5);
        action(&mut u, Action::Plus, 5);
        assert_eq!(u.draft.as_ref().unwrap().radius, 10);
        action(&mut u, Action::Cancel, 1);
        assert_eq!(u.configuration(19).radius, 5);
        action(&mut u, Action::Open, 1);
        action(&mut u, Action::Plus, 10);
        action(&mut u, Action::Apply, 1);
        assert_eq!(u.configuration(19).radius, 15);
        assert!(!u.configuration(19).enabled);
        action(&mut u, Action::Toggle, 1);
        assert_eq!(u.configuration(19).center_province_id, Some(149));
        u.selected.as_mut().unwrap().province = 151;
        action(&mut u, Action::Open, 1);
        assert_eq!(u.draft.as_ref().unwrap().center, 149);
    }
    #[test]
    fn stale_army_action_is_discarded() {
        let mut u = model();
        let old = Unit {
            army: 0x100,
            id: 18,
            province: 149,
        };
        u.apply_action(Queued {
            generation: 1,
            unit: old,
            action: Action::Toggle,
            step: 1,
        })
        .unwrap();
        assert!(!u.configuration(19).enabled);
        assert!(u.events.is_empty());
    }
    #[test]
    fn radius_change_requests_new_scope_without_touching_saved_mode() {
        let mut u = model();
        u.set_configuration(19, true, 5, Some(149)).unwrap();
        u.reconcile(true).unwrap();
        let revision = u.revision;
        u.set_configuration(19, true, 6, Some(149)).unwrap();
        u.reconcile(true).unwrap();
        assert_eq!(u.revision, revision + 1);
        assert_eq!(u.intent.as_ref().unwrap().radius, 6);
        assert!(matches!(
            u.events.last(),
            Some(UiEvent::PreviewRequest {
                intent: Some(_),
                ..
            })
        ));
    }
    #[test]
    fn glow_diagnostics_record_changes_without_per_frame_spam() {
        let mut previous = None;
        let hidden = GlowObservation {
            army_id: Some(19),
            desired: false,
            before_c5: 1,
            after_c5: 0,
            invoked: true,
        };
        assert!(changed_glow(&mut previous, hidden.clone()));
        // Even when native parent show resets it every frame, identical
        // before/after corrections are emitted only once.
        for _ in 0..100 {
            assert!(!changed_glow(&mut previous, hidden.clone()));
        }
        let enabled = GlowObservation {
            desired: true,
            before_c5: 0,
            after_c5: 1,
            ..hidden.clone()
        };
        assert!(changed_glow(&mut previous, enabled.clone()));
        assert!(!changed_glow(&mut previous, enabled.clone()));
        let failed = GlowObservation {
            after_c5: 0,
            ..enabled
        };
        assert!(changed_glow(&mut previous, failed));
    }
    #[test]
    fn exceptional_render_never_certifies_refresh_and_unwinds_fill_stack() {
        *lock(preview()).unwrap() = Preview {
            ticket: Some(Ticket {
                mode: 12,
                ..Default::default()
            }),
            thread: thread_id(),
            ..Default::default()
        };
        FILLS.with(|s| {
            s.borrow_mut().push(Some(Fill {
                data: 1,
                capacity: 2,
                mode: 12,
                option: 26,
            }))
        });
        let mut frame = HookFrame {
            args: [0; 12],
            result: usize::MAX,
            return_address: 0,
            slot: 0,
            fault: 1,
        };
        frame.args[1] = 12;
        secondary_after(&mut frame);
        renderer_after(&mut frame);
        fill_after(&mut frame);
        let mut p = lock(preview()).unwrap();
        let t = p.ticket.as_ref().unwrap();
        assert!(!t.rendered);
        assert!(!t.validated);
        assert!(t.error.is_some());
        FILLS.with(|s| assert!(s.borrow().is_empty()));
        *p = Preview::default();
    }
}
