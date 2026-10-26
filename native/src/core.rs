//! Owned Rust binding to the statically linked core_bridge ABI v1.
//! No game memory, native order submission, dynamic DLL loading or Python runtime.
use crate::Result;
use serde::Serialize;
use serde_json::{Map, Value};
use std::{ffi::c_char, mem::size_of, ptr};

const VERSION: u32 = 1;
const MAX_PROVINCES: usize = 1_000_000;
const MAX_EDGES: usize = 8_000_000;
const MAX_ENEMIES: usize = 1_000_000;
const MAX_TEXT: usize = 4096;
pub const ENABLE: u32 = 1;
pub const DISABLE: u32 = 2;
pub const TICK: u32 = 3;
pub const BEGIN_SETTINGS: u32 = 4;
pub const MANUAL_COMMAND: u32 = 1;
pub const DEFEATED: u32 = 2;
pub const MOVE: u32 = 1;
pub const STOP: u32 = 2;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct ArmyKey {
    id: u64,
    generation: u64,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Province {
    id: u32,
    flags: u32,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Edge {
    from: u32,
    to: u32,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Enemy {
    key: ArmyKey,
    province: u32,
    flags: u32,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Route {
    province: u32,
    hops: i32,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Create {
    size: u32,
    version: u32,
    army: ArmyKey,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct World {
    size: u32,
    version: u32,
    session_utf8: *const c_char,
    session_bytes: u32,
    flags: u32,
    snapshot_id: u64,
    day: i64,
    army: ArmyKey,
    province: u32,
    destination: u32,
    army_flags: u32,
    province_count: u32,
    provinces: *const Province,
    range_edges: *const Edge,
    edge_count: u32,
    enemy_count: u32,
    enemies: *const Enemy,
    routes: *const Route,
    route_count: u32,
    route_context_bytes: u32,
    route_context_utf8: *const c_char,
    routes_snapshot_id: u64,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct RawDecision {
    size: u32,
    version: u32,
    command: u32,
    destination: u32,
    sequence: u64,
    status: u32,
    notification: u32,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct RawConfiguration {
    size: u32,
    version: u32,
    army: ArmyKey,
    center: u32,
    radius: i32,
    enabled: u32,
    status: u32,
}
extern "C" {
    fn rc_create(input: *const Create, output: *mut u64) -> i32;
    fn rc_destroy(handle: u64) -> i32;
    fn rc_world(handle: u64, operation: u32, world: *const World, output: *mut RawDecision) -> i32;
    fn rc_ack(handle: u64, sequence: u64, outcome: u32) -> i32;
    fn rc_settings(handle: u64, operation: u32, radius: i32) -> i32;
    fn rc_preview(
        handle: u64,
        world: *const World,
        buffer: *mut u32,
        capacity: u32,
        needed: *mut u32,
    ) -> i32;
    fn rc_preview_from(
        handle: u64,
        world: *const World,
        center: u32,
        radius: i32,
        buffer: *mut u32,
        capacity: u32,
        needed: *mut u32,
    ) -> i32;
    fn rc_event(handle: u64, event: u32, output: *mut RawDecision) -> i32;
    fn rc_configuration(handle: u64, output: *mut RawConfiguration) -> i32;
    fn rc_bind_configuration(
        handle: u64,
        world: *const World,
        configuration: *const RawConfiguration,
    ) -> i32;
}

fn object<'a>(v: &'a Value, label: &str) -> Result<&'a Map<String, Value>> {
    v.as_object()
        .ok_or_else(|| format!("{label}: expected object"))
}
fn field<'a>(v: &'a Value, name: &str) -> Result<&'a Value> {
    object(v, "record")?
        .get(name)
        .ok_or_else(|| format!("Missing snapshot field {name}"))
}
fn boolean(v: &Value) -> Result<u32> {
    v.as_bool()
        .map(u32::from)
        .ok_or_else(|| "Expected real boolean, not number/string".into())
}
fn unsigned_text(text: &str) -> Result<u64> {
    let (digits, radix) = if text.starts_with("0x") || text.starts_with("0X") {
        (&text[2..], 16)
    } else {
        (text, 10)
    };
    if digits.is_empty()
        || !digits.bytes().all(|c| {
            if radix == 16 {
                c.is_ascii_hexdigit()
            } else {
                c.is_ascii_digit()
            }
        })
    {
        return Err("Expected decimal/0x integer with no sign or whitespace".into());
    }
    u64::from_str_radix(digits, radix).map_err(|_| "Unsigned integer exceeds uint64".into())
}
fn unsigned(v: &Value, bits: u32, nonzero: bool) -> Result<u64> {
    let number = match v {
        Value::String(s) => unsigned_text(s)?,
        Value::Number(n) => n
            .as_u64()
            .ok_or("Expected exact unsigned integer, not float")?,
        _ => return Err("Expected exact unsigned integer".into()),
    };
    if (bits < 64 && number > ((1u64 << bits) - 1)) || (nonzero && number == 0) {
        return Err(format!("Integer outside uint{bits} range"));
    }
    Ok(number)
}
fn signed(v: &Value, bits: u32) -> Result<i64> {
    let number = match v {
        Value::String(text) => {
            if let Some(digits) = text.strip_prefix('-') {
                if digits.is_empty() || !digits.bytes().all(|c| c.is_ascii_digit()) {
                    return Err("Expected signed decimal integer".into());
                }
                let magnitude = unsigned_text(digits)?;
                if magnitude > 1u64 << 63 {
                    return Err("Integer below int64 minimum".into());
                }
                if magnitude == 1u64 << 63 {
                    i64::MIN
                } else {
                    -(magnitude as i64)
                }
            } else {
                i64::try_from(unsigned_text(text)?).map_err(|_| "Integer above int64 maximum")?
            }
        }
        Value::Number(n) => n
            .as_i64()
            .ok_or("Expected exact signed integer, not float")?,
        _ => return Err("Expected exact signed integer".into()),
    };
    if bits < 64 && (number < -(1i64 << (bits - 1)) || number > ((1i64 << (bits - 1)) - 1)) {
        return Err(format!("Integer outside int{bits} range"));
    }
    Ok(number)
}
fn key(v: &Value) -> Result<ArmyKey> {
    Ok(ArmyKey {
        id: unsigned(field(v, "id")?, 64, true)?,
        generation: unsigned(field(v, "generation")?, 64, false)?,
    })
}
fn text(v: &Value, required: bool) -> Result<String> {
    let s = v.as_str().ok_or("Expected UTF-8 text")?;
    if s.as_bytes().contains(&0) || s.len() > MAX_TEXT || (required && s.is_empty()) {
        return Err("Invalid text length or embedded NUL".into());
    }
    Ok(s.into())
}
fn rows(v: &Value, maximum: usize) -> Result<&[Value]> {
    let list = v.as_array().ok_or("Expected bounded array")?;
    if list.len() > maximum {
        return Err("Array exceeds ABI count bound".into());
    }
    Ok(list)
}
fn check(operation: &str, result: i32) -> Result<()> {
    if result == 0 {
        return Ok(());
    }
    let name = match result {
        1 => "INVALID_ARGUMENT",
        2 => "ABI_MISMATCH",
        3 => "INVALID_HANDLE",
        4 => "INVALID_WORLD",
        5 => "REJECTED",
        6 => "BUFFER_TOO_SMALL",
        7 => "OUT_OF_MEMORY",
        8 => "INTERNAL_ERROR",
        _ => "UNKNOWN_RESULT",
    };
    Err(format!("core {operation}: {name} ({result})"))
}

/// Owns every pointee. POD pointers are constructed only after parsing finishes,
/// borrow these allocations, and are never exposed through the public interface.
struct Snapshot {
    scalar: World,
    session: String,
    route_context: String,
    provinces: Vec<Province>,
    edges: Vec<Edge>,
    enemies: Vec<Enemy>,
    routes: Vec<Route>,
}
impl Snapshot {
    fn parse(value: &Value) -> Result<Self> {
        object(value, "snapshot")?;
        let session = text(field(value, "session_id")?, true)?;
        let army = field(value, "army")?;
        let destination = field(army, "destination")?;
        let mut scalar = World {
            size: size_of::<World>() as u32,
            version: VERSION,
            snapshot_id: unsigned(field(value, "snapshot_id")?, 64, true)?,
            day: signed(field(value, "day")?, 64)?,
            flags: boolean(field(value, "complete")?)? | (boolean(field(value, "paused")?)? << 1),
            army: key(field(army, "key")?)?,
            province: unsigned(field(army, "province")?, 32, true)? as u32,
            destination: if destination.is_null() {
                0
            } else {
                unsigned(destination, 32, false)? as u32
            },
            ..World::default()
        };
        for (i, name) in [
            "in_battle",
            "retreating",
            "movement_locked",
            "can_accept_orders",
        ]
        .iter()
        .enumerate()
        {
            scalar.army_flags |= boolean(field(army, name)?)? << i;
        }
        let mut provinces = Vec::new();
        for p in rows(field(value, "provinces")?, MAX_PROVINCES)? {
            provinces.push(Province {
                id: unsigned(field(p, "id")?, 32, true)? as u32,
                flags: boolean(field(p, "owned_by_player")?)?
                    | (boolean(field(p, "occupied_by_hostile")?)? << 1),
            });
        }
        let mut edges = Vec::new();
        let edge_value = field(value, "range_edges")?;
        if let Some(mapping) = edge_value.as_object() {
            for (origin, neighbors) in mapping {
                let from = unsigned(&Value::String(origin.clone()), 32, true)? as u32;
                let neighbors = rows(neighbors, MAX_PROVINCES)?;
                if edges
                    .len()
                    .checked_add(neighbors.len())
                    .is_none_or(|n| n > MAX_EDGES)
                {
                    return Err("Too many range edges".into());
                }
                for target in neighbors {
                    edges.push(Edge {
                        from,
                        to: unsigned(target, 32, true)? as u32,
                    });
                }
            }
        } else {
            for edge in rows(edge_value, MAX_EDGES)? {
                let pair = rows(edge, 2)?;
                if pair.len() != 2 {
                    return Err("Range edge must contain exactly two entries".into());
                }
                edges.push(Edge {
                    from: unsigned(&pair[0], 32, true)? as u32,
                    to: unsigned(&pair[1], 32, true)? as u32,
                });
            }
        }
        let mut enemies = Vec::new();
        for enemy in rows(field(value, "enemies")?, MAX_ENEMIES)? {
            enemies.push(Enemy {
                key: key(field(enemy, "key")?)?,
                province: unsigned(field(enemy, "province")?, 32, false)? as u32,
                flags: boolean(field(enemy, "visible")?)?
                    | (boolean(field(enemy, "legally_attackable")?)? << 1),
            });
        }
        let mut route_context = String::new();
        let mut routes = Vec::new();
        let route = field(value, "routes")?;
        if !route.is_null() {
            scalar.flags |= 4 | (boolean(field(route, "complete")?)? << 3);
            scalar.routes_snapshot_id = unsigned(field(route, "snapshot_id")?, 64, false)?;
            route_context = text(field(route, "path_context")?, false)?;
            let steps = object(field(route, "steps")?, "route steps")?;
            if steps.len() > MAX_PROVINCES {
                return Err("Too many route steps".into());
            }
            for (province, hops) in steps {
                // Null is never a hop sentinel. Omitted provinces are unreachable
                // only when the routes-complete flag is set by the host.
                routes.push(Route {
                    province: unsigned(&Value::String(province.clone()), 32, true)? as u32,
                    hops: signed(hops, 32)? as i32,
                });
            }
        }
        Ok(Self {
            scalar,
            session,
            route_context,
            provinces,
            edges,
            enemies,
            routes,
        })
    }
    fn pod(&self) -> World {
        World {
            session_utf8: self.session.as_ptr().cast(),
            session_bytes: self.session.len() as u32,
            provinces: if self.provinces.is_empty() {
                ptr::null()
            } else {
                self.provinces.as_ptr()
            },
            province_count: self.provinces.len() as u32,
            range_edges: if self.edges.is_empty() {
                ptr::null()
            } else {
                self.edges.as_ptr()
            },
            edge_count: self.edges.len() as u32,
            enemies: if self.enemies.is_empty() {
                ptr::null()
            } else {
                self.enemies.as_ptr()
            },
            enemy_count: self.enemies.len() as u32,
            routes: if self.routes.is_empty() {
                ptr::null()
            } else {
                self.routes.as_ptr()
            },
            route_count: self.routes.len() as u32,
            route_context_utf8: if self.route_context.is_empty() {
                ptr::null()
            } else {
                self.route_context.as_ptr().cast()
            },
            route_context_bytes: self.route_context.len() as u32,
            ..self.scalar
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Command {
    pub kind: u32,
    pub destination: Option<u32>,
    pub sequence: u64,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Decision {
    pub command: Option<Command>,
    pub status: u32,
    pub disabled_after_defeat: bool,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Configuration {
    pub army_id: u64,
    pub generation: u64,
    pub center: u32,
    pub radius: i32,
    pub enabled: bool,
    pub status: u32,
}
fn decision(output: RawDecision) -> Result<Decision> {
    if output.size != size_of::<RawDecision>() as u32
        || output.version != VERSION
        || output.status > 12
        || output.notification > 1
    {
        return Err("Invalid core decision ABI/enum".into());
    }
    let command = match output.command {
        0 if output.destination == 0 && output.sequence == 0 => None,
        MOVE if output.destination > 0 && output.sequence > 0 => Some(Command {
            kind: MOVE,
            destination: Some(output.destination),
            sequence: output.sequence,
        }),
        STOP if output.destination == 0 && output.sequence > 0 => Some(Command {
            kind: STOP,
            destination: None,
            sequence: output.sequence,
        }),
        _ => return Err("Invalid core command payload".into()),
    };
    Ok(Decision {
        command,
        status: output.status,
        disabled_after_defeat: output.notification == 1,
    })
}
fn output() -> RawDecision {
    RawDecision {
        size: size_of::<RawDecision>() as u32,
        version: VERSION,
        ..RawDecision::default()
    }
}

/// A unique controller handle. Mutable calls serialize via `&mut self`; the C++
/// bridge also serializes its registry. Never clone or expose the opaque handle.
pub struct Core {
    handle: u64,
    army: ArmyKey,
}
impl Core {
    pub fn new(id: u64, generation: u64) -> Result<Self> {
        if id == 0 {
            return Err("Zero core army ID".into());
        }
        let army = ArmyKey { id, generation };
        let input = Create {
            size: size_of::<Create>() as u32,
            version: VERSION,
            army,
        };
        let mut handle = 0;
        check("create", unsafe { rc_create(&input, &mut handle) })?;
        if handle == 0 {
            return Err("Core returned zero handle".into());
        }
        Ok(Self { handle, army })
    }
    fn active(&self) -> Result<u64> {
        if self.handle == 0 {
            Err("Core is closed".into())
        } else {
            Ok(self.handle)
        }
    }
    pub fn close(&mut self) -> Result<()> {
        if self.handle != 0 {
            check("destroy", unsafe { rc_destroy(self.handle) })?;
            self.handle = 0;
        }
        Ok(())
    }
    pub fn world(&mut self, operation: u32, value: &Value) -> Result<Decision> {
        if !(ENABLE..=BEGIN_SETTINGS).contains(&operation) {
            return Err("Unknown core world operation".into());
        }
        let handle = self.active()?;
        let owned = Snapshot::parse(value)?;
        let pod = owned.pod();
        let mut out = output();
        check("world", unsafe {
            rc_world(handle, operation, &pod, &mut out)
        })?;
        decision(out)
    }
    pub fn bind(&mut self, value: &Value, center: u32, radius: i32, enabled: bool) -> Result<()> {
        if !(0..=1_000_000).contains(&radius) || (enabled && center == 0) {
            return Err("Invalid bound configuration".into());
        }
        let handle = self.active()?;
        let owned = Snapshot::parse(value)?;
        let pod = owned.pod();
        let config = RawConfiguration {
            size: size_of::<RawConfiguration>() as u32,
            version: VERSION,
            army: self.army,
            center,
            radius,
            enabled: u32::from(enabled),
            status: 0,
        };
        check("bind_configuration", unsafe {
            rc_bind_configuration(handle, &pod, &config)
        })
    }
    pub fn event(&mut self, event: u32) -> Result<Decision> {
        if event != MANUAL_COMMAND && event != DEFEATED {
            return Err("Unknown core event".into());
        }
        let mut out = output();
        check("event", unsafe {
            rc_event(self.active()?, event, &mut out)
        })?;
        decision(out)
    }
    pub fn ack(&mut self, sequence: u64, accepted: bool) -> Result<()> {
        if sequence == 0 {
            return Err("Zero command acknowledgement sequence".into());
        }
        check("ack", unsafe {
            rc_ack(self.active()?, sequence, if accepted { 1 } else { 2 })
        })
    }
    pub fn settings(&mut self, operation: u32, radius: i32) -> Result<()> {
        if !(1..=3).contains(&operation) {
            return Err("Unknown core settings operation".into());
        }
        check("settings", unsafe {
            rc_settings(self.active()?, operation, radius)
        })
    }
    pub fn config(&self) -> Result<Configuration> {
        let mut out = RawConfiguration {
            size: size_of::<RawConfiguration>() as u32,
            version: VERSION,
            ..RawConfiguration::default()
        };
        check("configuration", unsafe {
            rc_configuration(self.active()?, &mut out)
        })?;
        if out.size != size_of::<RawConfiguration>() as u32
            || out.version != VERSION
            || out.army.id != self.army.id
            || out.army.generation != self.army.generation
            || out.enabled > 1
            || out.status > 12
            || !(0..=1_000_000).contains(&out.radius)
        {
            return Err("Invalid core configuration ABI/payload".into());
        }
        Ok(Configuration {
            army_id: out.army.id,
            generation: out.army.generation,
            center: out.center,
            radius: out.radius,
            enabled: out.enabled == 1,
            status: out.status,
        })
    }
    pub fn preview(&mut self, value: &Value) -> Result<Vec<u32>> {
        self.preview_inner(value, None)
    }
    pub fn preview_from(&mut self, value: &Value, center: u32, radius: i32) -> Result<Vec<u32>> {
        if center == 0 || !(0..=1_000_000).contains(&radius) {
            return Err("Invalid explicit preview scope".into());
        }
        self.preview_inner(value, Some((center, radius)))
    }
    fn preview_inner(&mut self, value: &Value, explicit: Option<(u32, i32)>) -> Result<Vec<u32>> {
        let handle = self.active()?;
        let owned = Snapshot::parse(value)?;
        let pod = owned.pod();
        let call = |buffer: *mut u32, capacity: u32, needed: *mut u32| unsafe {
            match explicit {
                Some((center, radius)) => {
                    rc_preview_from(handle, &pod, center, radius, buffer, capacity, needed)
                }
                None => rc_preview(handle, &pod, buffer, capacity, needed),
            }
        };
        let mut needed = 0;
        let result = call(ptr::null_mut(), 0, &mut needed);
        if result != 0 && result != 6 {
            check("preview length", result)?;
        }
        if needed as usize > MAX_PROVINCES
            || (result == 0 && needed != 0)
            || (result == 6 && needed == 0)
        {
            return Err("Invalid core preview length".into());
        }
        if needed == 0 {
            return Ok(Vec::new());
        }
        let capacity = needed;
        let mut buffer = vec![0; capacity as usize];
        check("preview", call(buffer.as_mut_ptr(), capacity, &mut needed))?;
        if needed > capacity {
            return Err("Core preview exceeded buffer".into());
        }
        buffer.truncate(needed as usize);
        Ok(buffer)
    }
}
impl Drop for Core {
    fn drop(&mut self) {
        if self.handle != 0 {
            let _ = unsafe { rc_destroy(self.handle) };
            self.handle = 0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::mem::{align_of, offset_of};
    const ID: u64 = (1 << 63) + 0x19d300000036;
    const GENERATION: u64 = (1 << 63) + 19;
    fn snapshot() -> Value {
        json!({"session_id":"测试战局/load-1","snapshot_id":1,"day":100,"complete":true,"paused":false,
        "army":{"key":{"id":ID.to_string(),"generation":format!("0x{GENERATION:x}")},"province":1,"destination":null,"in_battle":false,"retreating":false,"movement_locked":false,"can_accept_orders":true},
        "provinces":[{"id":1,"owned_by_player":true,"occupied_by_hostile":false},{"id":2,"owned_by_player":true,"occupied_by_hostile":true},{"id":3,"owned_by_player":true,"occupied_by_hostile":false},{"id":4,"owned_by_player":true,"occupied_by_hostile":false}],
        "range_edges":{"1":[2],"2":[1,3],"3":[2,4],"4":[3]},
        "enemies":[{"key":{"id":(ID+1).to_string(),"generation":1},"province":3,"visible":true,"legally_attackable":true}],
        "routes":{"snapshot_id":1,"complete":true,"path_context":"军队当前要塞上下文","steps":{"1":0,"2":1}}})
    }
    #[test]
    fn abi_sizes_alignment_and_offsets_match_header() {
        assert_eq!(
            (
                size_of::<ArmyKey>(),
                size_of::<Province>(),
                size_of::<Edge>(),
                size_of::<Enemy>(),
                size_of::<Route>()
            ),
            (16, 8, 8, 24, 8)
        );
        assert_eq!(
            (
                size_of::<Create>(),
                size_of::<World>(),
                size_of::<RawDecision>(),
                size_of::<RawConfiguration>()
            ),
            (24, 136, 32, 40)
        );
        assert_eq!(align_of::<World>(), 8);
        assert_eq!(offset_of!(World, session_utf8), 8);
        assert_eq!(offset_of!(World, snapshot_id), 24);
        assert_eq!(offset_of!(World, day), 32);
        assert_eq!(offset_of!(World, army), 40);
        assert_eq!(offset_of!(World, province), 56);
        assert_eq!(offset_of!(World, provinces), 72);
        assert_eq!(offset_of!(World, range_edges), 80);
        assert_eq!(offset_of!(World, enemies), 96);
        assert_eq!(offset_of!(World, routes), 104);
        assert_eq!(offset_of!(World, route_context_utf8), 120);
        assert_eq!(offset_of!(World, routes_snapshot_id), 128);
        assert_eq!(offset_of!(RawDecision, sequence), 16);
        assert_eq!(offset_of!(RawConfiguration, army), 8);
        assert_eq!(offset_of!(RawConfiguration, center), 24);
    }
    #[test]
    fn strict_integer_bool_text_and_null_hops() {
        assert_eq!(
            unsigned(&json!(u64::MAX.to_string()), 64, true).unwrap(),
            u64::MAX
        );
        assert_eq!(signed(&json!(i64::MIN.to_string()), 64).unwrap(), i64::MIN);
        for v in [
            json!(true),
            json!(1.0),
            json!(-1),
            json!(" 1"),
            json!("+1"),
            json!("0x"),
            json!("18446744073709551616"),
            Value::Null,
        ] {
            assert!(unsigned(&v, 64, false).is_err(), "{v}");
        }
        assert!(boolean(&json!(1)).is_err());
        assert!(text(&json!("bad\u{0}session"), true).is_err());
        assert!(text(&json!("中".repeat(1400)), false).is_err());
        let mut value = snapshot();
        value["routes"]["steps"]["2"] = Value::Null;
        assert!(Snapshot::parse(&value).is_err());
        value = snapshot();
        value["range_edges"] = json!([[1, 2, 3]]);
        assert!(Snapshot::parse(&value).is_err());
        value = snapshot();
        value["complete"] = json!(1);
        assert!(Snapshot::parse(&value).is_err());
    }
    #[test]
    fn complete_decision_rejection_retry_ack_stop_flow() {
        let mut core = Core::new(ID, GENERATION).unwrap();
        let mut w = snapshot();
        core.world(ENABLE, &w).unwrap();
        let c = core.config().unwrap();
        assert_eq!((c.army_id, c.generation), (ID, GENERATION));
        let issued = core.world(TICK, &w).unwrap();
        assert_eq!(issued.status, 3);
        let command = issued.command.unwrap();
        assert_eq!((command.kind, command.destination), (MOVE, Some(2)));
        assert_eq!(core.world(TICK, &w).unwrap().status, 10);
        core.ack(command.sequence, false).unwrap();
        assert!(core.world(TICK, &w).unwrap().command.is_none());
        w["day"] = json!(101);
        let retry = core.world(TICK, &w).unwrap().command.unwrap();
        assert!(retry.sequence > command.sequence);
        assert!(core.ack(command.sequence, true).is_err());
        core.ack(retry.sequence, true).unwrap();
        w["army"]["destination"] = json!(2);
        let stop = core.world(DISABLE, &w).unwrap().command.unwrap();
        assert_eq!((stop.kind, stop.destination), (STOP, None));
        core.ack(stop.sequence, true).unwrap();
        assert!(!core.config().unwrap().enabled);
        core.close().unwrap();
        core.close().unwrap();
        assert!(core.world(TICK, &w).is_err());
    }
    #[test]
    fn binding_and_preview_ignore_route_barrier_without_mutating_origin() {
        let mut core = Core::new(ID, GENERATION).unwrap();
        let mut w = snapshot();
        core.bind(&w, 3, 1, true).unwrap();
        assert_eq!(core.config().unwrap().center, 3);
        assert_eq!(core.preview(&w).unwrap(), [2, 3, 4]);
        let before = core.config().unwrap();
        assert_eq!(core.preview_from(&w, 4, 0).unwrap(), [4]);
        assert_eq!(core.config().unwrap(), before);
        assert_eq!(w["army"]["province"], json!(1));
        w["routes"] = Value::Null;
        assert_eq!(core.world(TICK, &w).unwrap().status, 12);
        assert_eq!(core.preview(&w).unwrap(), [2, 3, 4]);
    }
    #[test]
    fn settings_and_lifecycle_events_clear_pending_work() {
        let mut core = Core::new(ID, GENERATION).unwrap();
        let w = snapshot();
        core.world(ENABLE, &w).unwrap();
        core.world(BEGIN_SETTINGS, &w).unwrap();
        core.settings(1, 2).unwrap();
        assert_eq!(core.preview(&w).unwrap(), [1, 2, 3]);
        assert_eq!(core.config().unwrap().radius, 5);
        core.settings(2, 0).unwrap();
        assert_eq!(core.config().unwrap().radius, 2);
        let command = core.world(TICK, &w).unwrap().command.unwrap();
        core.event(MANUAL_COMMAND).unwrap();
        assert!(core.ack(command.sequence, true).is_err());
        assert!(!core.config().unwrap().enabled);
        core.world(ENABLE, &w).unwrap();
        assert!(core.event(DEFEATED).unwrap().disabled_after_defeat);
        assert!(!core.event(DEFEATED).unwrap().disabled_after_defeat);
    }
    #[test]
    fn invalid_world_disables_controller_and_owned_buffers_survive_move() {
        let mut core = Core::new(ID, GENERATION).unwrap();
        let w = snapshot();
        let owned = Box::new(Snapshot::parse(&w).unwrap());
        drop(w);
        let pod = owned.pod();
        let mut out = output();
        check("owned lifetime", unsafe {
            rc_world(core.handle, ENABLE, &pod, &mut out)
        })
        .unwrap();
        assert!(core.config().unwrap().enabled);
        let mut invalid = snapshot();
        invalid["provinces"][1]["id"] = json!(1);
        assert!(core
            .world(TICK, &invalid)
            .unwrap_err()
            .contains("INVALID_WORLD"));
        assert!(!core.config().unwrap().enabled);
    }
    #[test]
    fn stale_routes_cannot_issue_move_and_empty_arrays_are_null() {
        let mut core = Core::new(ID, GENERATION).unwrap();
        let mut w = snapshot();
        w["snapshot_id"] = json!(2);
        core.world(ENABLE, &w).unwrap();
        assert_eq!(core.world(TICK, &w).unwrap().status, 12);
        w["enemies"] = json!([]);
        w["range_edges"] = json!([]);
        w["routes"] = Value::Null;
        let owned = Snapshot::parse(&w).unwrap();
        let pod = owned.pod();
        assert!(
            pod.enemies.is_null()
                && pod.range_edges.is_null()
                && pod.routes.is_null()
                && pod.route_context_utf8.is_null()
        );
    }
}
