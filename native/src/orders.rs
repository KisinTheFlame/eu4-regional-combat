//! Native legal route queries and strictly owned move/stop submissions.
//! No hooks: caller invalidates tokens on every external dispatcher/path mutation.
use crate::{memory::Memory, world, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

static ROUTE_POISONED: AtomicBool = AtomicBool::new(false);
const MOVE_PREFIX: &str = "48 89 5c 24 20 44 88 44 24 18 48 89 54 24 10 55";
const STOP_PREFIX: &str = "48 89 5c 24 10 55 56 57 41 54 41 55 41 56 41 57";
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Path {
    pub ids: Vec<u32>,
    pub nodes: Vec<usize>,
}
pub fn read_path(mem: &Memory, header: usize) -> Result<Path> {
    mem.readable(header, 0x18)?;
    let count = mem.i32(header + 0x10)?;
    if !(0..=50_000).contains(&count) || mem.u8(header + 0x14)? != 0 {
        return Err("Invalid/pending path header".into());
    }
    let mut node = mem.ptr(header)?;
    let mut previous = 0;
    let mut seen = BTreeSet::new();
    let mut path = Path {
        ids: Vec::with_capacity(count as usize),
        nodes: Vec::with_capacity(count as usize),
    };
    for _ in 0..count {
        if node == 0 || !seen.insert(node) {
            return Err("Path cycle/null".into());
        }
        mem.readable(node, 0x20)?;
        if mem.ptr(node + 8)? != previous || mem.u8(node + 0x18)? != 0 {
            return Err("Path previous link/tombstone".into());
        }
        let id = mem.i32(node)?;
        if id <= 0 {
            return Err("Invalid path province".into());
        }
        path.ids.push(id as u32);
        path.nodes.push(node);
        previous = node;
        node = mem.ptr(node + 0x10)?;
    }
    if node != 0 || mem.ptr(header + 8)? != previous {
        return Err("Path tail mismatch".into());
    }
    Ok(path)
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct OrderState {
    pub army: usize,
    pub army_id: u64,
    pub origin: u32,
    pub path: Path,
    pub day: i32,
    pub player: u64,
    identity: Vec<u64>,
    auxiliary: [usize; 2],
}
impl OrderState {
    fn same_identity(&self, other: &Self) -> bool {
        self.identity == other.identity
    }
}
fn idle_mission(mem: &Memory, army: usize) -> Result<usize> {
    let mission = mem.ptr(army + 0x1f8)?;
    if mission == 0 {
        return Ok(0);
    }
    if mission != mem.ptr(mem.at(0x2340020))? || mem.ptr(mission)? != mem.at(0x1d1e800) {
        return Err("Native mission".into());
    }
    let vt = mem.ptr(mission)?;
    for (slot, rva, prefix) in [
        (0x50, 0x8f480, "33 c0 c3"),
        (0x78, 0x8f450, "32 c0 c3"),
        (0x80, 0x8f450, "32 c0 c3"),
    ] {
        if mem.ptr(vt + slot)? != mem.at(rva) {
            return Err("Idle mission slot changed".into());
        }
        mem.check(rva, prefix)?;
    }
    Ok(mission)
}
/// No movement writes; rejects pause, battle/siege, followers and every unknown task.
pub fn inspect(mem: &Memory, army: usize, army_id: u64, ui_thread: u32) -> Result<OrderState> {
    world::require_thread(ui_thread)?;
    let ctx = world::context(mem)?;
    world::resolve_army(mem, army_id, army)?;
    if army_id == 0
        || mem.ptr(army)? != mem.at(0x1c42540)
        || mem.u64(army + 0x20)? != army_id
        || mem.u64(army + 0xd0)? != ctx.player
    {
        return Err("Army identity/class changed".into());
    }
    let origin_ptr = mem.ptr(army + 0xe8)?;
    let origin = mem.u32(origin_ptr + 0x20)?;
    if origin == 0 {
        return Err("Invalid origin".into());
    }
    let path = read_path(mem, army + 0x100)?;
    let begin = mem.ptr(army + 0x30)?;
    let end = mem.ptr(army + 0x38)?;
    if world::span(mem, begin, end, 8, world::MAX_UNITS)? == 0 {
        return Err("Empty regiment vector".into());
    }
    for (offset, label) in [
        (0x202, "Movement locked"),
        (0x203, "Retreat"),
        (0x204, "Shattered retreat"),
        (0x207, "Exiled"),
    ] {
        if mem.u8(army + offset)? != 0 {
            return Err(label.into());
        }
    }
    for (offset, label) in [
        (0xc0, "Battle"),
        (0xc8, "Siege context"),
        (0x50, "Attached to another unit"),
        (0x58, "Has followers"),
        (0x98, "Native context98"),
        (0xa0, "Native contextA0"),
    ] {
        if mem.ptr(army + offset)? != 0 {
            return Err(label.into());
        }
    }
    let mission = idle_mission(mem, army)?;
    if mem.ptr(army + 0xa8)? != mem.ptr(army + 0xb0)? {
        return Err("Native associated context vector".into());
    }
    let manager = mem.ptr(ctx.world + 0x1e00)?;
    if mem.ptr(manager)? != mem.at(0x1cb8460) {
        return Err("Unsupported manager".into());
    }
    let pause = mem.ptr(manager + 0x418)?;
    mem.check(0x7e01b0, "40 53 48 83 ec 20 80 79 48 00 48 8b d9 74 0e")?;
    if mem.ptr(pause + 0x50)? != manager || mem.call(mem.at(0x7e01b0), &[pause])? as u8 != 0 {
        return Err("Paused or invalid pause owner".into());
    }
    if world::context(mem)? != ctx {
        return Err("Order context changed during preflight".into());
    }
    Ok(OrderState {
        army,
        army_id,
        origin,
        path,
        day: ctx.day,
        player: ctx.player,
        identity: vec![
            ctx.world as u64,
            army as u64,
            army_id,
            ctx.player,
            ctx.day as u64,
            origin_ptr as u64,
            origin as u64,
            begin as u64,
            end as u64,
            manager as u64,
            pause as u64,
            mission as u64,
        ],
        auxiliary: [mem.ptr(army + 0xf0)?, mem.ptr(army + 0xf8)?],
    })
}

/// Retains the temporary header only for a synchronous consumer. Native Move
/// copies nodes; cleanup rejects any alias to old or newly installed army nodes.
pub struct RouteView<'a> {
    pub header: usize,
    pub ids: &'a [u32],
    pub origin: u32,
    pub destination: u32,
}
pub struct Routes {
    busy: bool,
}
impl Routes {
    pub fn new(mem: &Memory) -> Result<Self> {
        if Self::poisoned() {
            return Err("Routes quarantined after unsafe cleanup/native exception".into());
        }
        mem.check(0x96c520, "4c 89 4c 24 20 48 89 54 24 10 48 89 4c 24 08 55")?;
        mem.check(0x17394f0, "e9 2b 45 02 00 cc cc cc cc cc cc cc cc cc cc cc")?;
        Ok(Self { busy: false })
    }
    pub fn poisoned() -> bool {
        ROUTE_POISONED.load(Ordering::Acquire)
    }
    fn cleanup(mem: &Memory, army: usize, header: usize, original: &Path) -> Result<()> {
        let current = read_path(mem, army + 0x100)?;
        let protected: BTreeSet<_> = original
            .nodes
            .iter()
            .chain(current.nodes.iter())
            .copied()
            .collect();
        let path = read_path(mem, header)?;
        if path.nodes.iter().any(|n| protected.contains(n)) {
            return Err("Temporary route aliases army path".into());
        }
        // Validate the WHOLE chain before the first deallocation.
        for node in path.nodes {
            mem.call(mem.at(0x17394f0), &[node, 0x20])?;
        }
        mem.write(header, &[0; 0x18])?;
        Ok(())
    }
    pub fn distance(
        &mut self,
        mem: &Memory,
        army: usize,
        army_id: u64,
        ui_thread: u32,
        goal: u32,
    ) -> Result<Option<usize>> {
        self.with_route(mem, army, army_id, ui_thread, goal, |route| {
            Ok(route.ids.len())
        })
    }
    pub fn with_route<T, F: FnOnce(RouteView<'_>) -> Result<T>>(
        &mut self,
        mem: &Memory,
        army: usize,
        army_id: u64,
        ui_thread: u32,
        goal: u32,
        consume: F,
    ) -> Result<Option<T>> {
        if self.busy || Self::poisoned() {
            return Err("Route helper busy/quarantined".into());
        }
        self.busy = true;
        let result = (|| {
            let start = Instant::now();
            let before = inspect(mem, army, army_id, ui_thread)?;
            let ctx = world::context(mem)?;
            let provinces = world::province_map(mem, ctx)?;
            let origin = mem.ptr(army + 0xe8)?;
            if goal == 0
                || goal as usize >= provinces.len()
                || before.origin as usize >= provinces.len()
                || provinces[before.origin as usize] != origin
            {
                return Err("Unknown route origin/goal".into());
            }
            let mut policy = mem.at(0x1c3af98);
            // Native D5D680 replacement branch: +09=0, not append semantics.
            let mut options = [0u64; 9];
            let options_ptr = options.as_mut_ptr() as usize;
            mem.write(options_ptr + 8, &[1])?;
            mem.write(options_ptr + 12, &(-1i32).to_le_bytes())?;
            mem.write(options_ptr + 0x14, &0x2d2d2du64.to_le_bytes())?;
            let mut header = [0u64; 3];
            let h = header.as_mut_ptr() as usize;
            if inspect(mem, army, army_id, ui_thread)? != before {
                return Err("Route context changed before query".into());
            }
            let queried = mem.call(
                mem.at(0x96c520),
                &[
                    &mut policy as *mut usize as usize,
                    army,
                    origin,
                    provinces[goal as usize],
                    h,
                    options_ptr,
                    0,
                    0,
                ],
            );
            let operation = (|| {
                let success = match queried {
                    Ok(value) => value as u8 != 0,
                    Err(e) => {
                        ROUTE_POISONED.store(true, Ordering::Release);
                        return Err(format!("Native route exception: {e}"));
                    }
                };
                let path = read_path(mem, h)?;
                let old: BTreeSet<_> = before.path.nodes.iter().copied().collect();
                if path.nodes.iter().any(|n| old.contains(n)) {
                    return Err("Temporary route aliases original path".into());
                }
                if inspect(mem, army, army_id, ui_thread)? != before {
                    return Err("Route query changed army context/path".into());
                }
                if !success {
                    if goal == before.origin {
                        return Err("Native rejected actual origin".into());
                    }
                    return Ok(None);
                }
                if (goal == before.origin && !path.ids.is_empty())
                    || (goal != before.origin
                        && (path.ids.is_empty()
                            || path.ids.last() != Some(&goal)
                            || path.ids.first() == Some(&before.origin)))
                {
                    return Err("Native route endpoint/origin mismatch".into());
                }
                for &id in &path.ids {
                    if id == 0 || id as usize >= provinces.len() {
                        return Err("Unknown native route province".into());
                    }
                    let g = mem.ptr(provinces[id as usize] + 0x28)?;
                    if mem.u32(g + 0x150)? != id {
                        return Err("Route geometry identity changed".into());
                    }
                    let flags = mem.u8(g + 0x228)?;
                    // A selected sea/lake/impassable route is conservatively excluded;
                    // do not strip nodes or claim no alternative route can exist.
                    if flags & 8 == 0 || flags & 0x10 != 0 || mem.u8(g + 0x229)? & 8 != 0 {
                        return Ok(None);
                    }
                }
                if start.elapsed().as_secs_f64() > 5.0 {
                    return Err("Native route deadline exceeded".into());
                }
                if inspect(mem, army, army_id, ui_thread)? != before {
                    return Err("Route context changed before consumer".into());
                }
                consume(RouteView {
                    header: h,
                    ids: &path.ids,
                    origin: before.origin,
                    destination: goal,
                })
                .map(Some)
            })();
            let cleaned = Self::cleanup(mem, army, h, &before.path);
            if let Err(e) = cleaned {
                ROUTE_POISONED.store(true, Ordering::Release);
                return Err(format!("Unsafe native route cleanup: {e}"));
            }
            operation
        })();
        self.busy = false;
        result
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Token {
    pub session_id: String,
    pub army_generation: u64,
    pub task_revision: u64,
    pub manual_epoch: u64,
    pub sequence: u64,
}
impl Token {
    fn validate(&self) -> Result<()> {
        if self.session_id.is_empty() || self.session_id.len() > 256 || self.sequence == 0 {
            Err("Invalid order token".into())
        } else {
            Ok(())
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Move,
    Stop,
}
#[derive(Clone, Debug)]
pub struct OrderRequest {
    pub army: usize,
    pub army_id: u64,
    pub ui_thread: u32,
    pub action: Action,
    pub destination: Option<u32>,
    pub token: Token,
}
#[derive(Clone, Debug, Serialize)]
pub struct Receipt {
    pub token: Token,
    pub army_id: u64,
    pub origin: u32,
    pub destination: u32,
    pub path: Path,
}
impl Receipt {
    fn owns(&self, state: &OrderState, token: &Token) -> bool {
        if self.army_id != state.army_id
            || self.token.session_id != token.session_id
            || self.token.army_generation != token.army_generation
            || self.token.manual_epoch != token.manual_epoch
        {
            return false;
        }
        owned_suffix(self.origin, &self.path, state.origin, &state.path)
    }
}
fn owned_suffix(origin: u32, original: &Path, current_origin: u32, current: &Path) -> bool {
    if original.ids.len() != original.nodes.len()
        || current.ids.len() != current.nodes.len()
        || current.ids.len() > original.ids.len()
    {
        return false;
    }
    let consumed = original.ids.len() - current.ids.len();
    if current_origin
        != if consumed == 0 {
            origin
        } else {
            original.ids[consumed - 1]
        }
    {
        return false;
    }
    original.ids[consumed..] == current.ids && original.nodes[consumed..] == current.nodes
}
#[derive(Clone, Debug, Serialize)]
pub struct OrderResult {
    pub accepted: bool,
    pub mutated: bool,
    pub quarantined: bool,
    pub reason: String,
    pub receipt: Option<Receipt>,
}
pub struct Orders {
    receipts: BTreeMap<u64, Receipt>,
    sequences: BTreeMap<(String, u64, u64), u64>,
    routes: Routes,
    busy: bool,
    quarantine: Option<String>,
}
impl Orders {
    /// Call before installing Move/Stop hooks; prefix validation must see original code.
    pub fn new(mem: &Memory) -> Result<Self> {
        mem.check(0xd50340, MOVE_PREFIX)?;
        mem.check(0xd4fcb0, STOP_PREFIX)?;
        Ok(Self {
            receipts: BTreeMap::new(),
            sequences: BTreeMap::new(),
            routes: Routes::new(mem)?,
            busy: false,
            quarantine: None,
        })
    }
    pub fn revoke(&mut self, army_id: u64) -> bool {
        self.receipts.remove(&army_id).is_some()
    }
    pub fn clear(&mut self) {
        self.receipts.clear();
        self.sequences.clear();
    }
    pub fn quarantined(&self) -> bool {
        self.quarantine.is_some() || Routes::poisoned()
    }
    pub fn status(&self) -> serde_json::Value {
        serde_json::json!({"busy":self.busy,"quarantined":self.quarantined(),"reason":self.quarantine,"receipts":self.receipts.len()})
    }
    /// `guard` must freshly certify exact session/config/manual token, main thread,
    /// current target admissibility and own roster before and after native calls.
    /// Caller marks this entire invocation as its own mutation for its hooks.
    pub fn execute<F: Fn() -> Result<()>>(
        &mut self,
        mem: &Memory,
        request: &OrderRequest,
        guard: F,
    ) -> OrderResult {
        let mut mutated = false;
        let mut receipt = None;
        if self.busy || self.quarantined() {
            return OrderResult {
                accepted: false,
                mutated: false,
                quarantined: self.quarantined(),
                reason: self
                    .quarantine
                    .clone()
                    .unwrap_or_else(|| "Writer busy/routes quarantined".into()),
                receipt: None,
            };
        }
        self.busy = true;
        let result: Result<String> = (|| {
            request.token.validate()?;
            guard()?;
            let before = inspect(mem, request.army, request.army_id, request.ui_thread)?;
            let scope = (
                request.token.session_id.clone(),
                request.army_id,
                request.token.army_generation,
            );
            if self
                .sequences
                .get(&scope)
                .is_some_and(|s| request.token.sequence <= *s)
            {
                return Err("Replayed order sequence".into());
            }
            let owned = self
                .receipts
                .get(&request.army_id)
                .is_some_and(|r| r.owns(&before, &request.token));
            if (!before.path.ids.is_empty() || request.action == Action::Stop) && !owned {
                return Err("No valid path ownership receipt".into());
            }
            let stable = || -> Result<()> {
                guard()?;
                if inspect(mem, request.army, request.army_id, request.ui_thread)? != before {
                    return Err("Order context changed before mutation".into());
                }
                Ok(())
            };
            let after = |expected: &[u32]| -> Result<OrderState> {
                guard()?;
                let state = inspect(mem, request.army, request.army_id, request.ui_thread)?;
                if !state.same_identity(&before) || state.path.ids != expected {
                    return Err("Native installed path mismatch".into());
                }
                Ok(state)
            };
            if request.action == Action::Stop {
                stable()?;
                if !before.path.ids.is_empty() {
                    mutated = true;
                    mem.call(mem.at(0xd4fcb0), &[request.army, 0, 0])?;
                }
                after(&[])?;
                self.receipts.remove(&request.army_id);
                self.sequences.insert(scope, request.token.sequence);
                return Ok("Owned movement cancelled".to_owned());
            }
            let destination = request
                .destination
                .filter(|&id| id > 0 && id <= i32::MAX as u32)
                .ok_or("Invalid move destination")?;
            let consumed = self.routes.with_route(
                mem,
                request.army,
                request.army_id,
                request.ui_thread,
                destination,
                |route| {
                    stable()?;
                    if route.origin != before.origin || route.destination != destination {
                        return Err("Fresh route destination/origin changed".into());
                    }
                    if !route.ids.is_empty() {
                        mutated = true;
                        mem.call(mem.at(0xd50340), &[request.army, route.header, 1, 0])?;
                    } else if !before.path.ids.is_empty() {
                        mutated = true;
                        mem.call(mem.at(0xd4fcb0), &[request.army, 0, 0])?;
                    }
                    let state = after(route.ids)?;
                    Ok(Receipt {
                        token: request.token.clone(),
                        army_id: request.army_id,
                        origin: before.origin,
                        destination,
                        path: state.path,
                    })
                },
            )?;
            let accepted = consumed.ok_or("No admissible native land route")?;
            guard()?;
            self.receipts.insert(request.army_id, accepted.clone());
            self.sequences.insert(scope, request.token.sequence);
            receipt = Some(accepted);
            Ok("Native complete path verified and temporary chain freed".into())
        })();
        self.busy = false;
        match result {
            Ok(reason) => OrderResult {
                accepted: true,
                mutated,
                quarantined: false,
                reason,
                receipt,
            },
            Err(reason) => {
                if mutated || Routes::poisoned() {
                    self.quarantine = Some(reason.clone());
                }
                OrderResult {
                    accepted: false,
                    mutated,
                    quarantined: self.quarantined(),
                    reason,
                    receipt: None,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn path(ids: &[u32], nodes: &[usize]) -> Path {
        Path {
            ids: ids.into(),
            nodes: nodes.into(),
        }
    }
    #[test]
    fn suffix_ownership_requires_origin_and_exact_nodes() {
        let p = path(&[2, 3, 4], &[20, 30, 40]);
        assert!(owned_suffix(1, &p, 2, &path(&[3, 4], &[30, 40])));
        assert!(!owned_suffix(1, &p, 1, &path(&[3, 4], &[30, 40])));
        assert!(!owned_suffix(1, &p, 2, &path(&[3, 4], &[300, 400])));
    }
    #[test]
    fn complete_consumption_matches_last_arrival() {
        let p = path(&[2, 3], &[20, 30]);
        assert!(owned_suffix(1, &p, 3, &path(&[], &[])));
        assert!(!owned_suffix(1, &p, 2, &path(&[], &[])));
    }
    #[test]
    fn longer_or_malformed_chain_is_never_owned() {
        assert!(!owned_suffix(
            1,
            &path(&[2], &[20]),
            1,
            &path(&[2, 3], &[20, 30])
        ));
        assert!(!owned_suffix(1, &path(&[2], &[]), 1, &path(&[2], &[20])));
    }
    #[test]
    fn task_revision_changes_do_not_erase_path_receipt_but_manual_epoch_does() {
        let t = Token {
            session_id: "load1".into(),
            army_generation: 1,
            task_revision: 1,
            manual_epoch: 0,
            sequence: 1,
        };
        let state = OrderState {
            army: 100,
            army_id: 7,
            origin: 1,
            path: path(&[2], &[20]),
            day: 1,
            player: 3,
            identity: vec![],
            auxiliary: [0, 0],
        };
        let r = Receipt {
            token: t.clone(),
            army_id: 7,
            origin: 1,
            destination: 2,
            path: state.path.clone(),
        };
        let mut n = t;
        n.task_revision = 2;
        assert!(r.owns(&state, &n));
        n.manual_epoch = 1;
        assert!(!r.owns(&state, &n));
    }
    #[test]
    fn session_and_generation_bind_receipt() {
        let t = Token {
            session_id: "load1".into(),
            army_generation: 1,
            task_revision: 1,
            manual_epoch: 0,
            sequence: 1,
        };
        let s = OrderState {
            army: 100,
            army_id: 7,
            origin: 1,
            path: path(&[2], &[20]),
            day: 1,
            player: 3,
            identity: vec![],
            auxiliary: [0, 0],
        };
        let r = Receipt {
            token: t.clone(),
            army_id: 7,
            origin: 1,
            destination: 2,
            path: s.path.clone(),
        };
        let mut n = t;
        n.session_id = "load2".into();
        assert!(!r.owns(&s, &n));
        n.session_id = "load1".into();
        n.army_generation = 2;
        assert!(!r.owns(&s, &n));
    }
    #[test]
    fn actual_local_memory_chain_validates_every_link_and_pending_flag() {
        let m = Memory { base: 0 };
        let mut header = [0u64; 3];
        let mut first = [0u64; 4];
        let mut second = [0u64; 4];
        let h = header.as_mut_ptr() as usize;
        let a = first.as_mut_ptr() as usize;
        let b = second.as_mut_ptr() as usize;
        let put = |p, v: u64| m.write(p, &v.to_le_bytes()).unwrap();
        put(h, a as u64);
        put(h + 8, b as u64);
        put(h + 16, 2);
        put(a, 2);
        put(a + 16, b as u64);
        put(b, 3);
        put(b + 8, a as u64);
        assert_eq!(read_path(&m, h).unwrap(), path(&[2, 3], &[a, b]));
        put(b + 8, 0);
        assert!(read_path(&m, h).unwrap_err().contains("previous"));
        put(b + 8, a as u64);
        m.write(b + 0x18, &[1]).unwrap();
        assert!(read_path(&m, h).unwrap_err().contains("tombstone"));
        m.write(b + 0x18, &[0]).unwrap();
        m.write(h + 0x14, &[1]).unwrap();
        assert!(read_path(&m, h).unwrap_err().contains("pending"));
    }
    #[test]
    fn empty_path_requires_zero_head_and_tail() {
        let m = Memory { base: 0 };
        let mut h = [0u64; 3];
        let address = h.as_mut_ptr() as usize;
        assert!(read_path(&m, address).unwrap().ids.is_empty());
        m.write(address + 8, &1u64.to_le_bytes()).unwrap();
        assert!(read_path(&m, address).is_err());
    }
}
