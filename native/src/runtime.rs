//! Main-thread coordinator. Hook callbacks only update independent boundary state;
//! no runtime mutex is held while invoking game code or save callbacks.
use crate::{
    core::Core,
    hooks::{self, HookFrame},
    memory::Memory,
    orders::{self, Action, OrderRequest, Orders, Token},
    saves,
    ui::{Ui, UiEvent, UiLabels},
    world::{self, Context, FowProof, SnapshotRequest},
    Result,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{
        atomic::{AtomicU32, Ordering},
        Mutex, OnceLock,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
fn tid() -> u32 {
    unsafe { GetCurrentThreadId() }
}
static MEM: OnceLock<Memory> = OnceLock::new();
static RUNTIME: Mutex<Option<Runtime>> = Mutex::new(None);
static OWN: AtomicU32 = AtomicU32::new(0);
static UI_THREAD: AtomicU32 = AtomicU32::new(0);
static BOUNDARY: OnceLock<Mutex<Boundary>> = OnceLock::new();
fn memory() -> Result<Memory> {
    MEM.get().copied().ok_or("Runtime not installed".into())
}
fn boundary() -> std::sync::MutexGuard<'static, Boundary> {
    BOUNDARY
        .get_or_init(|| Mutex::new(Boundary::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}
struct Boundary {
    nonce: String,
    session: u64,
    revision: u64,
    epoch: u64,
    depth: u32,
    refresh_thread: u32,
    before: Option<(Context, u8, u64)>,
    proof: Option<FowProof>,
    fog: u8,
    changes: Vec<(u64, &'static str)>,
}
impl Boundary {
    fn new() -> Self {
        Self {
            nonce: format!(
                "{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis()
            ),
            session: 0,
            revision: 0,
            epoch: 0,
            depth: 0,
            refresh_thread: 0,
            before: None,
            proof: None,
            fog: 0,
            changes: vec![],
        }
    }
    fn id(&self) -> String {
        format!("regional-combat/{}/{}", self.nonce, self.session)
    }
    fn invalidate(&mut self) {
        self.revision += 1;
        self.proof = None;
    }
    fn rotate(&mut self) {
        self.session += 1;
        self.invalidate();
        self.changes.clear();
    }
}
extern "C" fn fow_before(_: *mut HookFrame) {
    crate::guard(|| {
        let mut b = boundary();
        b.depth += 1;
        if b.depth != 1 {
            if b.refresh_thread != tid() {
                b.invalidate();
            }
            return Ok(());
        }
        b.invalidate();
        b.refresh_thread = tid();
        b.before = None;
        let m = memory()?;
        if let Ok(c) = world::fow_context(&m) {
            b.before = Some((c, m.u8(c.world + 0x23a6)?, b.revision));
        }
        Ok(())
    });
}
extern "C" fn fow_after(f: *mut HookFrame) {
    crate::guard(|| {
        let mut b = boundary();
        b.depth = b.depth.saturating_sub(1);
        if b.depth != 0 {
            return Ok(());
        }
        let old = b.before.take();
        let thread = b.refresh_thread;
        b.refresh_thread = 0;
        if unsafe { (*f).fault } != 0 {
            b.invalidate();
            return Ok(());
        }
        let m = memory()?;
        if let Some((before, fog, revision)) = old {
            if let Ok(after) = world::fow_context(&m) {
                if before == after && revision == b.revision && fog == m.u8(after.world + 0x23a6)? {
                    b.epoch += 1;
                    b.fog = fog;
                    b.proof = Some(FowProof {
                        session_id: b.id(),
                        world: after.world,
                        day: after.day,
                        player: after.player,
                        epoch: b.epoch,
                        revision: b.revision,
                        ui_thread: thread,
                    });
                }
            }
        }
        Ok(())
    });
}
extern "C" fn visibility_before(_: *mut HookFrame) {
    crate::guard(|| {
        let mut b = boundary();
        if b.depth == 0 || b.refresh_thread != tid() {
            b.invalidate();
        }
        Ok(())
    });
}
extern "C" fn daily_before(_: *mut HookFrame) {
    crate::guard(|| {
        boundary().invalidate();
        Ok(())
    });
}
fn change(id: u64, reason: &'static str) {
    let mut b = boundary();
    b.revision += 1; // Preserve FOW validity only until the next fresh refresh.
    b.proof = None;
    if b.changes.len() < 100_000 {
        b.changes.push((id, reason));
    } else {
        b.rotate();
    }
    drop(b);
    saves::invalidate_pending();
}
extern "C" fn path_before(f: *mut HookFrame) {
    crate::guard(|| {
        if OWN.load(Ordering::SeqCst) == tid() || saves::load_in_progress() {
            return Ok(());
        }
        let m = memory()?;
        let a = unsafe { (*f).args[0] };
        let context = match world::fow_context(&m) {
            Ok(c) => c,
            Err(_) => return Ok(()),
        };
        if a != 0 && m.ptr(a)? == m.at(0x1c42540) && m.u64(a + 0xd0)? == context.player {
            let id = m.u64(a + 0x20)?;
            if world::fow_context(&m)? == context && !saves::load_in_progress() {
                change(id, "external-path-mutation");
            }
        }
        Ok(())
    });
}
extern "C" fn dispatch_before(f: *mut HookFrame) {
    crate::guard(|| {
        if OWN.load(Ordering::SeqCst) == tid() || saves::load_in_progress() {
            return Ok(());
        }
        let m = memory()?;
        let c = unsafe { (*f).args[1] };
        let v = m.ptr(c)?;
        if v == m.at(0x1d1d3f8) || v == m.at(0x1d1da88) {
            let id = m.u64(c + 0x58)?;
            if let Ok(roster) = world::own_roster(&m) {
                if roster.iter().any(|a| a.land && a.id == id) {
                    change(id, "external-movement-dispatch");
                }
            }
        }
        Ok(())
    });
}
extern "C" fn defeat_before(f: *mut HookFrame) {
    crate::guard(|| {
        if saves::load_in_progress() {
            return Ok(());
        }
        let m = memory()?;
        let context = match world::fow_context(&m) {
            Ok(c) => c,
            Err(_) => return Ok(()),
        };
        let a = unsafe { &(*f).args };
        let index = a[3] & 255;
        if index > 1
            || m.u8(a[0] + 0x44)? != 0
            || m.ptr(a[0] + if index == 0 { 0x20 } else { 0x28 })? != a[1]
            || m.ptr(a[0] + if index == 0 { 0x28 } else { 0x20 })? != a[2]
        {
            return Ok(());
        }
        let count = m.i32(a[2] + 0xf8)?;
        if !(0..=1024).contains(&count) {
            return Err("Defeat roster bound".into());
        }
        let mut node = m.ptr(a[2] + 0xe8)?;
        let mut seen = BTreeSet::new();
        let mut ids = vec![];
        while node != 0 {
            if seen.len() >= count as usize || !seen.insert(node) {
                return Err("Defeat roster cycle/count".into());
            }
            let army = m.ptr(node)?;
            if m.ptr(army)? != m.at(0x1c42540) {
                return Ok(());
            }
            if m.u64(army + 0xd0)? == context.player {
                ids.push(m.u64(army + 0x20)?);
            }
            node = m.ptr(node + 0x10)?;
        }
        if seen.len() != count as usize {
            return Err("Defeat roster incomplete".into());
        }
        if world::fow_context(&m)? != context || saves::load_in_progress() {
            return Ok(());
        }
        for id in ids {
            change(id, "battle-defeat");
        }
        Ok(())
    });
}
pub fn load_begin() {
    boundary().rotate();
    crate::emit(json!({"event":"native-load-begin"}));
}
fn proof(m: Memory) -> Result<FowProof> {
    if saves::load_in_progress() {
        return Err("Load in progress".into());
    }
    let b = boundary();
    let p = b.proof.clone().ok_or("Waiting for completed FOW refresh")?;
    if b.depth != 0
        || p.ui_thread != tid()
        || UI_THREAD.load(Ordering::SeqCst) != tid()
        || p.session_id != b.id()
    {
        return Err("FOW thread/session unavailable".into());
    }
    world::validate_fow(&m, &p)?;
    if m.u8(p.world + 0x23a6)? != b.fog {
        return Err("Fog mode changed".into());
    }
    Ok(p)
}
fn fresh(m: Memory, p: &FowProof, revision: u64) -> Result<()> {
    if proof(m)? != *p || boundary().revision != revision {
        Err("Decision boundary changed".into())
    } else {
        Ok(())
    }
}
struct Task {
    army: usize,
    id: u64,
    generation: u64,
    enabled: bool,
    stop: bool,
    center: u32,
    radius: u32,
    revision: u64,
    manual: u64,
    due: Option<i32>,
    retry: Instant,
    core: Option<Core>,
    current_target: Option<u32>,
    last_error: Option<String>,
}
struct Runtime {
    m: Memory,
    geography: world::GeographyCache,
    ui: Ui,
    orders: Orders,
    tasks: BTreeMap<u64, Task>,
    session: String,
    generation: u64,
    serial: u64,
    identity: Option<(usize, u64)>,
    pending_preview: Option<(u64, crate::ui::PreviewIntent)>,
    cursor: u64,
    preview_retry: Instant,
}
fn with_runtime<T>(f: impl FnOnce(&mut Runtime) -> Result<T>) -> Result<T> {
    let mut r = RUNTIME
        .lock()
        .map_err(|_| "Runtime lock poisoned")?
        .take()
        .ok_or("Runtime busy")?;
    // Always put it back, including contained Rust panics. Native calls have their
    // own SEH boundary; reentrant hooks cannot borrow this state.
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(&mut r)));
    *RUNTIME.lock().map_err(|_| "Runtime lock poisoned")? = Some(r);
    match result {
        Ok(v) => v,
        Err(_) => Err("Runtime callback panic contained".into()),
    }
}
impl Runtime {
    fn sync_boundary(&mut self) -> Result<()> {
        let (session, changes) = {
            let mut b = boundary();
            (b.id(), std::mem::take(&mut b.changes))
        };
        if self.session != session {
            self.geography.clear();
            self.tasks.clear();
            self.orders.clear();
            self.ui.reset_on_ui()?;
            self.pending_preview = None;
            self.session = session;
            self.identity = None;
            crate::emit(json!({"event":"combat-session","session":self.session}));
        }
        for (id, reason) in changes {
            self.disable(id, reason)?;
        }
        Ok(())
    }
    fn disable(&mut self, id: u64, reason: &str) -> Result<()> {
        if let Some(c) = self.tasks.get_mut(&id) {
            if !c.enabled && !c.stop {
                return Ok(());
            }
            c.enabled = false;
            c.stop = false;
            c.manual += 1;
            c.revision += 1;
            c.core = None;
            c.due = None;
            self.orders.revoke(id);
            self.ui
                .set_configuration(id, false, c.radius, Some(c.center as i32))?;
            saves::invalidate_pending();
            crate::emit(json!({"event":"combat-disabled","armyId":id.to_string(),"reason":reason}));
        }
        Ok(())
    }
    fn snapshot_config(&mut self) -> Result<saves::Snapshot> {
        self.sync_boundary()?;
        let roster = world::own_roster(&self.m)?;
        let valid: BTreeMap<_, _> = roster
            .into_iter()
            .filter(|x| x.land)
            .map(|x| (x.id, x.address))
            .collect();
        Ok(saves::Snapshot {
            version: 1,
            armies: self
                .tasks
                .values()
                .filter(|c| valid.get(&c.id) == Some(&c.army))
                .map(|c| saves::StoredArmy {
                    army_id: c.id.to_string(),
                    generation: c.generation.to_string(),
                    enabled: c.enabled,
                    center: c.center,
                    radius: c.radius as i32,
                })
                .collect(),
        })
    }
    fn restore(&mut self, snapshot: &saves::Snapshot) -> Result<saves::RestoreReport> {
        self.sync_boundary()?;
        snapshot.validate()?;
        if !self.tasks.is_empty() {
            return Err("Restore would overwrite newer configuration".into());
        }
        let ctx = world::context(&self.m)?;
        let roster = world::own_roster(&self.m)?;
        let own: BTreeMap<_, _> = roster
            .into_iter()
            .filter(|x| x.land)
            .map(|x| (x.id, x.address))
            .collect();
        if snapshot.armies.iter().any(|c| c.center > 50_000) {
            return Err("Restore center bound".into());
        }
        for c in &snapshot.armies {
            let id = c.army_id.parse::<u64>().map_err(|e| e.to_string())?;
            if let Some(&army) = own.get(&id) {
                if c.center > 50_000 {
                    return Err("Restore center bound".into());
                }
                self.generation += 1;
                self.tasks.insert(
                    id,
                    Task {
                        army,
                        id,
                        generation: self.generation,
                        enabled: c.enabled,
                        stop: false,
                        center: c.center,
                        radius: c.radius as u32,
                        revision: 1,
                        manual: 0,
                        due: None,
                        retry: Instant::now(),
                        core: None,
                        current_target: None,
                        last_error: None,
                    },
                );
                self.ui
                    .set_configuration(id, c.enabled, c.radius as u32, Some(c.center as i32))?;
            }
        }
        let actual = self.snapshot_config()?;
        crate::emit(json!({"event":"combat-restored","count":actual.armies.len(),"day":ctx.day}));
        Ok(saves::RestoreReport {
            snapshot: actual,
            day: ctx.day,
            session_id: self.session.clone(),
        })
    }
    fn events(&mut self) -> Result<()> {
        for e in self.ui.take_events() {
            match e {
                UiEvent::ConfigurationChanged {
                    army,
                    army_id,
                    enabled,
                    radius,
                    center_province_id,
                    reason,
                } => {
                    world::resolve_army(&self.m, army_id, army)?;
                    let center = match center_province_id {
                        Some(c) if c > 0 => c as u32,
                        _ => self.m.u32(self.m.ptr(army + 0xe8)? + 0x20)?,
                    };
                    if radius > 1_000_000 || center == 0 || center > 50_000 {
                        return Err("UI config bounds".into());
                    }
                    saves::invalidate_pending();
                    if let Some(c) = self.tasks.get_mut(&army_id) {
                        if c.army == army {
                            c.stop = !enabled && c.enabled && reason == "toggle";
                            c.enabled = enabled;
                            c.center = center;
                            c.radius = radius;
                            c.revision += 1;
                            c.due = None;
                            c.retry = Instant::now();
                            continue;
                        }
                    }
                    self.generation += 1;
                    self.tasks.insert(
                        army_id,
                        Task {
                            army,
                            id: army_id,
                            generation: self.generation,
                            enabled,
                            stop: false,
                            center,
                            radius,
                            revision: 1,
                            manual: 0,
                            due: None,
                            retry: Instant::now(),
                            core: None,
                            current_target: None,
                            last_error: None,
                        },
                    );
                }
                UiEvent::PreviewRequest { revision, intent } => {
                    self.pending_preview = intent.map(|i| (revision, i));
                    self.preview_retry = Instant::now();
                }
                _ => {}
            }
        }
        Ok(())
    }
    fn preview(&mut self) -> Result<()> {
        if let Some((revision, intent)) = self.pending_preview.clone() {
            let scope_started = Instant::now();
            world::resolve_army(&self.m, intent.army_id, intent.army)?;
            let scope = world::scope(
                &self.m,
                &mut self.geography,
                intent.army,
                intent.center_province_id as u32,
                intent.radius,
            )?;
            let ids = scope["range"]
                .as_array()
                .ok_or("Missing geographic range")?
                .iter()
                .map(|v| {
                    v.as_i64()
                        .map(|n| n as i32)
                        .ok_or("Invalid geographic ID".to_string())
                })
                .collect::<Result<Vec<_>>>()?;
            let scope_us = scope_started.elapsed().as_micros();
            let render_started = Instant::now();
            self.ui.apply_scope(
                revision,
                intent.army_id,
                intent.center_province_id,
                intent.radius,
                ids,
            )?;
            crate::emit(
                json!({"event":"preview-timing","scope_us":scope_us,"render_us":render_started.elapsed().as_micros(),"geography_metrics":scope["geography_metrics"]}),
            );
            self.pending_preview = None;
        }
        Ok(())
    }
    fn step(&mut self) -> Result<()> {
        let ctx = match world::context(&self.m) {
            Ok(c) => c,
            Err(_) => return Ok(()),
        };
        let identity = (ctx.world, ctx.player);
        if self.identity.is_some() && self.identity != Some(identity) {
            boundary().rotate();
            self.sync_boundary()?;
        }
        self.identity = Some(identity);
        self.events()?;
        if self.preview_retry <= Instant::now() {
            if let Err(e) = self.preview() {
                crate::emit(json!({"event":"preview-deferred","error":e}));
                self.preview_retry = Instant::now() + Duration::from_millis(500);
            }
        }
        let p = match proof(self.m) {
            Ok(p) => p,
            Err(_) => return Ok(()),
        };
        let candidates: Vec<_> = self
            .tasks
            .values()
            .filter(|c| {
                (c.enabled || c.stop) && c.due != Some(ctx.day) && c.retry <= Instant::now()
            })
            .map(|c| c.id)
            .collect();
        let Some(id) = candidates
            .iter()
            .find(|id| **id > self.cursor)
            .or(candidates.first())
            .copied()
        else {
            return Ok(());
        };
        self.cursor = id;
        let mut c = self.tasks.remove(&id).ok_or("Task vanished")?;
        if world::resolve_army(&self.m, id, c.army).is_err() {
            self.ui
                .set_configuration(id, false, c.radius, Some(c.center as i32))?;
            self.orders.revoke(id);
            saves::invalidate_pending();
            crate::emit(
                json!({"event":"combat-disabled","armyId":id.to_string(),"reason":"army-lifetime-or-owner-changed"}),
            );
            return Ok(());
        }
        let result = self.run_task(&mut c, &p);
        if let Err(e) = &result {
            c.retry = Instant::now() + Duration::from_millis(250);
            if c.last_error.as_ref() != Some(e) {
                crate::emit(json!({"event":"combat-deferred","armyId":id.to_string(),"reason":e}));
                c.last_error = Some(e.clone());
            }
        } else {
            c.last_error = None;
        }
        self.tasks.insert(id, c);
        Ok(())
    }
    fn read(&mut self, c: &Task, p: &FowProof, target: Option<u32>) -> Result<Value> {
        self.serial += 1;
        let rev = boundary().revision;
        world::snapshot(
            &self.m,
            &mut self.geography,
            &SnapshotRequest {
                army: c.army,
                army_id: c.id,
                generation: c.generation,
                center: c.center,
                radius: c.radius,
                snapshot_id: self.serial,
                current_target: target,
                fow: p.clone(),
            },
            || fresh(self.m, p, rev),
        )
    }
    fn run_task(&mut self, c: &mut Task, p: &FowProof) -> Result<()> {
        if c.stop && orders::read_path(&self.m, c.army + 0x100)?.ids.is_empty() {
            c.stop = false;
            c.core = None;
            self.orders.revoke(c.id);
            return Ok(());
        }
        let started = Instant::now();
        let result = self.read(c, p, c.current_target)?;
        let w = &result["snapshot"];
        let core_started = Instant::now();
        if c.core.is_none() {
            let mut core = Core::new(c.id, c.generation)?;
            core.bind(w, c.center, c.radius as i32, c.enabled || c.stop)?;
            c.core = Some(core);
        }
        let core = c.core.as_mut().unwrap();
        let config = core.config()?;
        if c.enabled && (!config.enabled || config.center != c.center) {
            core.bind(w, c.center, c.radius as i32, true)?;
        }
        if config.radius != c.radius as i32 {
            core.world(4, w)?;
            core.settings(1, c.radius as i32)?;
            core.settings(2, 0)?;
        }
        let mut decision = if c.stop {
            core.world(2, w)?
        } else {
            core.world(3, w)?
        };
        if decision.command.is_none() && c.stop {
            c.stop = false;
            self.orders.revoke(c.id);
        }
        c.due = Some(p.day);
        let core_us = core_started.elapsed().as_micros();
        crate::emit(
            json!({"event":"decision","armyId":c.id.to_string(),"day":p.day,"status":decision.status,"timing_ms":result["evidence"]["timing_ms"],"timing_us":result["evidence"]["timing_us"],"core_us":core_us,"geography_metrics":result["evidence"]["geography_metrics"]}),
        );
        if let Some(command) = decision.command.take() {
            let outcome = (|| -> Result<orders::OrderResult> {
                let rev = boundary().revision;
                let fresh_result = self.read(c, p, command.destination)?;
                crate::emit(
                    json!({"event":"command-recheck","armyId":c.id.to_string(),"timing_us":fresh_result["evidence"]["timing_us"],"geography_metrics":fresh_result["evidence"]["geography_metrics"]}),
                );
                if command.kind == 1
                    && !target_valid(
                        &result,
                        &fresh_result,
                        command.destination.ok_or("Missing move destination")?,
                        c.center,
                    )
                {
                    return Err("Target moved, disappeared or left range".into());
                }
                self.serial += 1;
                let token = Token {
                    session_id: self.session.clone(),
                    army_generation: c.generation,
                    task_revision: c.revision,
                    manual_epoch: c.manual,
                    sequence: self.serial,
                };
                fresh(self.m, p, rev)?;
                let req = OrderRequest {
                    army: c.army,
                    army_id: c.id,
                    ui_thread: tid(),
                    action: if command.kind == 1 {
                        Action::Move
                    } else {
                        Action::Stop
                    },
                    destination: command.destination,
                    token,
                };
                struct Own;
                impl Drop for Own {
                    fn drop(&mut self) {
                        OWN.store(0, Ordering::SeqCst);
                    }
                }
                OWN.store(tid(), Ordering::SeqCst);
                let _own = Own;
                Ok(self.orders.execute(&self.m, &req, || {
                    fresh(self.m, p, rev)?;
                    world::resolve_army(&self.m, c.id, c.army)?;
                    Ok(())
                }))
            })();
            let accepted = outcome.as_ref().map(|o| o.accepted).unwrap_or(false);
            c.core.as_mut().unwrap().ack(command.sequence, accepted)?;
            if accepted {
                if command.kind == 1 {
                    c.current_target = command.destination;
                } else {
                    c.stop = false;
                    c.current_target = None;
                }
            }
            if outcome
                .as_ref()
                .map(|o| o.quarantined || o.mutated && !o.accepted)
                .unwrap_or(false)
            {
                c.enabled = false;
                c.stop = false;
                c.core = None;
                c.manual += 1;
                self.orders.revoke(c.id);
                self.ui
                    .set_configuration(c.id, false, c.radius, Some(c.center as i32))?;
                saves::invalidate_pending();
            }
            crate::emit(
                json!({"event":"combat-command","armyId":c.id.to_string(),"action":command.kind,"destination":command.destination,"accepted":accepted,"result":outcome.as_ref().ok(),"error":outcome.as_ref().err(),"total_ms":started.elapsed().as_millis()}),
            );
        }
        Ok(())
    }
}
fn target_valid(before: &Value, after: &Value, destination: u32, center: u32) -> bool {
    if destination == center {
        return true;
    }
    if !after["range"]
        .as_array()
        .map(|r| r.iter().any(|v| v.as_u64() == Some(destination as u64)))
        .unwrap_or(false)
    {
        return false;
    }
    let lost = |r: &Value| {
        r["snapshot"]["provinces"]
            .as_array()
            .map(|p| {
                p.iter().any(|v| {
                    v["id"].as_u64() == Some(destination as u64)
                        && v["owned_by_player"] == true
                        && v["occupied_by_hostile"] == true
                })
            })
            .unwrap_or(false)
    };
    if lost(before) && lost(after) {
        return true;
    }
    let ids: BTreeSet<_> = before["snapshot"]["enemies"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| {
            e["province"].as_u64() == Some(destination as u64)
                && e["visible"] == true
                && e["legally_attackable"] == true
        })
        .filter_map(|e| e["key"]["id"].as_str())
        .collect();
    after["snapshot"]["enemies"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|e| {
            e["province"].as_u64() == Some(destination as u64)
                && e["visible"] == true
                && e["legally_attackable"] == true
                && e["key"]["id"]
                    .as_str()
                    .map(|id| ids.contains(id))
                    .unwrap_or(false)
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn evidence(id: &str, province: u32, visible: bool, scope: Vec<u32>) -> Value {
        json!({"range":scope,"snapshot":{"provinces":[],"enemies":[{"key":{"id":id,"generation":"0"},"province":province,"visible":visible,"legally_attackable":true}]}})
    }
    #[test]
    fn moved_hidden_replaced_or_outside_enemy_cannot_authorize_old_order() {
        let before = evidence("9007199254741001", 5, true, vec![4, 5, 6]);
        assert!(target_valid(&before, &before, 5, 4));
        for after in [
            evidence("9007199254741001", 6, true, vec![4, 5, 6]),
            evidence("9007199254741001", 5, false, vec![4, 5, 6]),
            evidence("9007199254741002", 5, true, vec![4, 5, 6]),
            evidence("9007199254741001", 5, true, vec![4, 6]),
        ] {
            assert!(!target_valid(&before, &after, 5, 4));
        }
    }
    #[test]
    fn recovered_province_requires_same_own_hostile_occupation_in_both_reads() {
        let before = json!({"range":[4,5],"snapshot":{"enemies":[],"provinces":[{"id":5,"owned_by_player":true,"occupied_by_hostile":true}]}});
        assert!(target_valid(&before, &before, 5, 4));
        let mut after = before.clone();
        after["snapshot"]["provinces"][0]["occupied_by_hostile"] = json!(false);
        assert!(!target_valid(&before, &after, 5, 4));
        assert!(target_valid(&before, &after, 4, 4));
    }
}
pub fn freeze() -> Result<saves::Snapshot> {
    with_runtime(|r| {
        let b = boundary();
        if b.id() != r.session {
            return Ok(saves::Snapshot::empty());
        }
        let changed: BTreeSet<_> = b.changes.iter().map(|(id, _)| *id).collect();
        Ok(saves::Snapshot {
            version: 1,
            armies: r
                .tasks
                .values()
                .map(|c| saves::StoredArmy {
                    army_id: c.id.to_string(),
                    generation: c.generation.to_string(),
                    enabled: c.enabled && !changed.contains(&c.id),
                    center: c.center,
                    radius: c.radius as i32,
                })
                .collect(),
        })
    })
}
pub fn restore(s: &saves::Snapshot) -> Result<saves::RestoreReport> {
    with_runtime(|r| r.restore(s))
}
fn frame(panel: Option<usize>) -> Result<()> {
    if saves::load_in_progress() {
        return Ok(());
    }
    let m = memory()?;
    if world::context(&m).is_err() {
        return Ok(());
    }
    let thread = tid();
    match UI_THREAD.compare_exchange(0, thread, Ordering::SeqCst, Ordering::SeqCst) {
        Ok(_) => {}
        Err(t) if t == thread => {}
        Err(_) => return Err("Game UI thread changed".into()),
    };
    // Save restore calls reborrow the coordinator, so pump it before taking state.
    with_runtime(|r| r.sync_boundary())?;
    saves::pump()?;
    with_runtime(|r| {
        if let Some(p) = panel {
            r.ui.on_panel_update(p)?;
        } else {
            r.ui.on_manager_frame()?;
        }
        r.step()
    })
}
extern "C" fn panel_after(f: *mut HookFrame) {
    crate::guard(|| {
        if unsafe { (*f).fault } != 0 {
            return Ok(());
        }
        frame(Some(unsafe { (*f).args[0] }))
    });
}
extern "C" fn manager_after(f: *mut HookFrame) {
    crate::guard(|| {
        if unsafe { (*f).fault } != 0 {
            return Ok(());
        }
        frame(None)
    });
}
pub fn install(m: Memory, labels: UiLabels) -> Result<()> {
    MEM.set(m).map_err(|_| "Runtime already installed")?;
    let orders = Orders::new(&m)?;
    let ui = Ui::install_with_labels(m, labels)?;
    let specs: [(
        usize,
        u32,
        &str,
        Option<hooks::Callback>,
        Option<hooks::Callback>,
    ); 10] = [
        (
            0x8137c0,
            2,
            "48 8b c4 88 50 10 55 53 56 57 41 54 41 55 41 56",
            None,
            Some(manager_after),
        ),
        (
            0x1450660,
            2,
            "48 89 5c 24 08 88 54 24 10 55 56 57 41 54 41 55",
            None,
            Some(panel_after),
        ),
        (
            0x8275e0,
            0,
            "48 89 5c 24 08 55 56 57 41 54 41 55 41 56 41 57",
            Some(fow_before),
            Some(fow_after),
        ),
        (
            0xa0b150,
            2,
            "48 89 5c 24 10 57 48 83 ec 20 4c 8b 41 28 0f b6",
            Some(visibility_before),
            None,
        ),
        (
            0x758430,
            1,
            "48 8b c4 55 53 56 57 41 54 41 55 41 56 41 57 48",
            Some(daily_before),
            None,
        ),
        (
            0xd50340,
            4,
            "48 89 5c 24 20 44 88 44 24 18 48 89 54 24 10 55",
            Some(path_before),
            None,
        ),
        (
            0xd4fcb0,
            3,
            "48 89 5c 24 10 55 56 57 41 54 41 55 41 56 41 57",
            Some(path_before),
            None,
        ),
        (
            0x14ca2d0,
            2,
            "48 89 5c 24 08 57 48 83 ec 20 48 83 79 58 00 48",
            Some(dispatch_before),
            None,
        ),
        (
            0x22bea0,
            4,
            "48 89 5c 24 10 48 89 6c 24 18 48 89 74 24 20 57",
            Some(defeat_before),
            None,
        ),
        (
            0x22b5a0,
            4,
            "44 88 4c 24 20 48 89 54 24 10 48 89 4c 24 08 55",
            Some(defeat_before),
            None,
        ),
    ];
    for (rva, _, prefix, _, _) in &specs {
        m.check(*rva, prefix)?;
    }
    for (rva, argc, _, before, after) in specs {
        hooks::observe(m.at(rva), argc, before, after)?;
    }
    *RUNTIME.lock().map_err(|_| "Runtime lock poisoned")? = Some(Runtime {
        m,
        geography: world::GeographyCache::default(),
        ui,
        orders,
        tasks: BTreeMap::new(),
        session: boundary().id(),
        generation: 0,
        serial: 0,
        identity: None,
        pending_preview: None,
        cursor: 0,
        preview_retry: Instant::now(),
    });
    Ok(())
}
