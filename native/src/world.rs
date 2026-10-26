//! Read-only, synchronous world evidence for the verified unrestricted EU4 build.
//! All addresses are RVAs from the retained native analysis and JS live probes.
//! The caller owns main-thread scheduling, FOW epochs and executable SHA checking.
use crate::{memory::Memory, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::time::Instant;

pub const PROVINCE_STRIDE: usize = 0x2e10;
pub const MAX_PROVINCES: usize = 50_000;
pub const MAX_UNITS: usize = 100_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Context {
    pub world: usize,
    pub day: i32,
    pub player: u64,
    pub country: usize,
    pub countries: usize,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct OwnedArmy {
    pub id: u64,
    pub address: usize,
    pub land: bool,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FowProof {
    pub session_id: String,
    pub world: usize,
    pub day: i32,
    pub player: u64,
    pub epoch: u64,
    pub revision: u64,
    pub ui_thread: u32,
}
#[derive(Clone, Debug)]
pub struct SnapshotRequest {
    pub army: usize,
    pub army_id: u64,
    pub generation: u64,
    pub center: u32,
    pub radius: u32,
    pub snapshot_id: u64,
    pub current_target: Option<u32>,
    pub fow: FowProof,
}
#[derive(Clone, Copy, Debug)]
pub(crate) struct Tag {
    pub value: u64,
    pub index: i16,
    pub kind: u8,
    pub valid: bool,
}
impl Tag {
    pub(crate) fn decode(value: u64) -> Self {
        Self {
            value,
            index: (value >> 32) as u16 as i16,
            kind: (value >> 48) as u8,
            valid: value >> 56 != 0,
        }
    }
    pub(crate) fn normal(self) -> bool {
        self.valid && self.index > 0 && self.kind != 7
    }
}
pub(crate) fn tag(mem: &Memory, address: usize) -> Result<Tag> {
    Ok(Tag::decode(mem.u64(address)?))
}
pub(crate) fn span(
    mem: &Memory,
    begin: usize,
    end: usize,
    stride: usize,
    maximum: usize,
) -> Result<usize> {
    let bytes = end.checked_sub(begin).ok_or("Reversed vector")?;
    if bytes % stride != 0 || bytes / stride > maximum {
        return Err("Vector bound/alignment".into());
    }
    if bytes > 0 {
        mem.readable(begin, bytes)?;
    }
    Ok(bytes / stride)
}
#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentThreadId() -> u32;
}
pub fn current_thread() -> u32 {
    #[cfg(windows)]
    {
        unsafe { GetCurrentThreadId() }
    }
    #[cfg(not(windows))]
    {
        0
    }
}
pub fn require_thread(expected: u32) -> Result<()> {
    if expected == 0 || current_thread() != expected {
        Err("Not on verified game/UI thread".into())
    } else {
        Ok(())
    }
}
pub fn context(mem: &Memory) -> Result<Context> {
    context_impl(mem, true)
}
/// Only the FOW boundary observer uses this while the engine daily update is
/// active. It does not authorize snapshot reads or native movement commands.
pub(crate) fn fow_context(mem: &Memory) -> Result<Context> {
    context_impl(mem, false)
}
fn context_impl(mem: &Memory, require_stable: bool) -> Result<Context> {
    let world = mem.ptr(mem.at(0x233fe78))?;
    mem.readable(world, 0x23a7)?;
    if require_stable && mem.u8(world + 0x1e10)? != 0 {
        return Err("Daily update in progress".into());
    }
    let offset = if mem.u8(world + 0x1e66)? == 7 && mem.u8(world + 0x1e6f)? != 0 {
        0x1e68
    } else {
        0x1e60
    };
    let player = tag(mem, world + offset)?;
    if !player.normal() {
        return Err("No controllable player".into());
    }
    let manager = mem.ptr(mem.at(0x233d8d0))?;
    let countries = mem.ptr(manager + 0x118)?;
    let country = mem.ptr(countries + player.index as usize * 8)?;
    if mem.u64(country + 0x20)? != player.value {
        return Err("Player country/tag mismatch".into());
    }
    Ok(Context {
        world,
        day: mem.i32(world + 0x1dd0)?,
        player: player.value,
        country,
        countries,
    })
}
pub fn own_roster(mem: &Memory) -> Result<Vec<OwnedArmy>> {
    let ctx = context(mem)?;
    let head = mem.ptr(ctx.country + 0xd18)?;
    let mut node = head;
    let mut nodes = BTreeSet::new();
    let mut ids = BTreeSet::new();
    let mut out = Vec::new();
    let mut observed = Vec::new();
    while node != 0 {
        if nodes.len() >= MAX_UNITS || !nodes.insert(node) {
            return Err("Own roster cycle/bound".into());
        }
        let army = mem.ptr(node)?;
        let next = mem.ptr(node + 0x10)?;
        let vtable = mem.ptr(army)?;
        let id = mem.u64(army + 0x20)?;
        if id == 0 || !ids.insert(id) || mem.u64(army + 0xd0)? != ctx.player {
            return Err("Own roster identity/owner".into());
        }
        if vtable != mem.at(0x1c42540) && vtable != mem.at(0x1cca7e0) {
            return Err("Unknown own unit class".into());
        }
        out.push(OwnedArmy {
            id,
            address: army,
            land: vtable == mem.at(0x1c42540),
        });
        observed.push((node, army, next, id, vtable));
        node = next;
    }
    if context(mem)? != ctx || mem.ptr(ctx.country + 0xd18)? != head {
        return Err("Own roster context changed".into());
    }
    for (node, army, next, id, vt) in observed {
        if mem.ptr(node)? != army
            || mem.ptr(node + 0x10)? != next
            || mem.u64(army + 0x20)? != id
            || mem.u64(army + 0xd0)? != ctx.player
            || mem.ptr(army)? != vt
        {
            return Err("Own roster changed".into());
        }
    }
    Ok(out)
}
pub fn resolve_army(mem: &Memory, id: u64, expected: usize) -> Result<OwnedArmy> {
    own_roster(mem)?
        .into_iter()
        .find(|a| a.id == id && a.address == expected && a.land)
        .ok_or_else(|| "Army lifetime/owner changed".into())
}
pub fn validate_fow(mem: &Memory, proof: &FowProof) -> Result<Context> {
    require_thread(proof.ui_thread)?;
    if proof.session_id.is_empty() || proof.session_id.len() > 256 || proof.epoch == 0 {
        return Err("Missing completed FOW epoch".into());
    }
    let ctx = context(mem)?;
    if ctx.world != proof.world || ctx.day != proof.day || ctx.player != proof.player {
        return Err("FOW context stale".into());
    }
    Ok(ctx)
}
fn province_array(mem: &Memory, ctx: Context) -> Result<(usize, usize)> {
    let map = mem.ptr(mem.at(0x233fed8))?;
    let pointers = mem.bytes(map + 0x6f0, 16)?;
    let first = batch_u64(&pointers, 0)? as usize;
    let end = batch_u64(&pointers, 8)? as usize;
    let count = span(mem, first, end, PROVINCE_STRIDE, MAX_PROVINCES)?;
    if count == 0 || mem.ptr(ctx.world + 0x1ca8)? != first {
        return Err("World/map array mismatch".into());
    }
    Ok((first, count))
}
pub(crate) fn province_map(mem: &Memory, ctx: Context) -> Result<Vec<usize>> {
    let (first, count) = province_array(mem, ctx)?;
    let mut out = Vec::with_capacity(count);
    for id in 0..count {
        let p = first + id * PROVINCE_STRIDE;
        if mem.i32(p + 0x20)? != id as i32 {
            return Err("Province ID/index invariant".into());
        }
        out.push(p);
    }
    Ok(out)
}
#[derive(Clone, Debug, PartialEq, Eq)]
struct Edge {
    to: u32,
    through: i32,
    kind: i32,
    address: usize,
}
#[derive(Clone, Debug)]
struct Province {
    id: u32,
    address: usize,
    geometry: usize,
    land: bool,
    lake: bool,
    impassable: bool,
    owned: bool,
    adjacent: usize,
    adjacent_end: usize,
    edges: Vec<Edge>,
}
impl Province {
    fn admissible(&self) -> bool {
        self.id > 0 && self.land && !self.lake && !self.impassable
    }
}

#[derive(Default, Debug, Serialize)]
struct GeographyMetrics {
    province_count: usize,
    adjacency_count: usize,
    scan_read_calls: usize,
    scan_read_bytes: usize,
    scan_us: u128,
    final_pointer_pair_reads: usize,
}
fn batch_u32(bytes: &[u8], offset: usize) -> Result<u32> {
    let end = offset.checked_add(4).ok_or("Batch offset overflow")?;
    Ok(u32::from_le_bytes(
        bytes
            .get(offset..end)
            .ok_or("Truncated geography batch")?
            .try_into()
            .unwrap(),
    ))
}
fn batch_u64(bytes: &[u8], offset: usize) -> Result<u64> {
    let end = offset.checked_add(8).ok_or("Batch offset overflow")?;
    Ok(u64::from_le_bytes(
        bytes
            .get(offset..end)
            .ok_or("Truncated geography batch")?
            .try_into()
            .unwrap(),
    ))
}
fn decode_edges(bytes: &[u8], id: usize, total: usize, address: usize) -> Result<Vec<Edge>> {
    if bytes.len() % 0x24 != 0 || bytes.len() / 0x24 > total {
        return Err("Adjacency vector bound/alignment".into());
    }
    let mut edges = Vec::with_capacity(bytes.len() / 0x24);
    for (j, record) in bytes.chunks_exact(0x24).enumerate() {
        let to = batch_u32(record, 0)? as i32;
        let from = batch_u32(record, 4)? as i32;
        let kind = batch_u32(record, 0x1c)? as i32;
        if from != id as i32
            || to < 0
            || to as usize >= total
            || to == from
            || !(0..=4).contains(&kind)
        {
            return Err("Invalid adjacency record".into());
        }
        edges.push(Edge {
            to: to as u32,
            through: batch_u32(record, 8)? as i32,
            kind,
            address: address
                .checked_add(j * 0x24)
                .ok_or("Adjacency address overflow")?,
        });
    }
    Ok(edges)
}
/// Operation-local copies of topology only. Deliberately do not copy an entire
/// province object: that would read its hidden unit-list field at +350. Ownership
/// remains separately read at +468; no fog, controller or unit data enters here.
fn read_geography_records<F: FnMut(usize, usize) -> Result<Vec<u8>>>(
    first: usize,
    count: usize,
    player: u64,
    mut read: F,
) -> Result<(Vec<Province>, GeographyMetrics)> {
    if count == 0 || count > MAX_PROVINCES {
        return Err("Province scan count bound".into());
    }
    let started = Instant::now();
    let mut metrics = GeographyMetrics {
        province_count: count,
        ..GeographyMetrics::default()
    };
    let mut nodes = Vec::with_capacity(count);
    for id in 0..count {
        let address = first
            .checked_add(id * PROVINCE_STRIDE)
            .ok_or("Province address overflow")?;
        let header = read(
            address
                .checked_add(0x20)
                .ok_or("Province header overflow")?,
            0x10,
        )?;
        metrics.scan_read_calls += 1;
        metrics.scan_read_bytes += 0x10;
        if header.len() != 0x10 || batch_u32(&header, 0)? != id as u32 {
            return Err("Province ID/index invariant".into());
        }
        let geometry = batch_u64(&header, 8)? as usize;
        if geometry == 0 {
            return Err("Null province geometry".into());
        }
        let fields = read(
            geometry
                .checked_add(0x150)
                .ok_or("Geometry address overflow")?,
            0xe0,
        )?;
        metrics.scan_read_calls += 1;
        metrics.scan_read_bytes += 0xe0;
        if fields.len() != 0xe0 || batch_u32(&fields, 0)? != id as u32 {
            return Err("Geometry ID mismatch".into());
        }
        let adjacent = batch_u64(&fields, 0x18)? as usize;
        let adjacent_end = batch_u64(&fields, 0x20)? as usize;
        let bytes = adjacent_end
            .checked_sub(adjacent)
            .ok_or("Reversed adjacency vector")?;
        if bytes % 0x24 != 0 || bytes / 0x24 > count {
            return Err("Adjacency vector bound/alignment".into());
        }
        metrics.adjacency_count += bytes / 0x24;
        if metrics.adjacency_count > 1_000_000 {
            return Err("Too many adjacency entries".into());
        }
        let edges = if bytes == 0 {
            Vec::new()
        } else {
            let records = read(adjacent, bytes)?;
            metrics.scan_read_calls += 1;
            metrics.scan_read_bytes += bytes;
            if records.len() != bytes {
                return Err("Truncated adjacency batch".into());
            }
            decode_edges(&records, id, count, adjacent)?
        };
        let owner_bytes = read(
            address
                .checked_add(0x468)
                .ok_or("Ownership address overflow")?,
            8,
        )?;
        metrics.scan_read_calls += 1;
        metrics.scan_read_bytes += 8;
        if owner_bytes.len() != 8 {
            return Err("Truncated owner batch".into());
        }
        let owner = Tag::decode(batch_u64(&owner_bytes, 0)?);
        let flags = fields[0xd8];
        nodes.push(Province {
            id: id as u32,
            address,
            geometry,
            land: flags & 8 != 0,
            lake: flags & 0x10 != 0,
            impassable: fields[0xd9] & 8 != 0,
            owned: owner.valid && owner.value == player,
            adjacent,
            adjacent_end,
            edges,
        });
    }
    metrics.scan_us = started.elapsed().as_micros();
    Ok((nodes, metrics))
}

/// Pure graph reachability is separately tested; scope ignores forts and route cost.
pub fn radius_members(center: u32, radius: u32, edges: &[(u32, u32)]) -> BTreeSet<u32> {
    let mut adjacency: BTreeMap<u32, Vec<u32>> = BTreeMap::new();
    for &(a, b) in edges {
        adjacency.entry(a).or_default().push(b);
    }
    let mut seen = BTreeSet::from([center]);
    let mut queue = VecDeque::from([(center, 0)]);
    while let Some((node, depth)) = queue.pop_front() {
        if depth >= radius {
            continue;
        }
        for &next in adjacency.get(&node).into_iter().flatten() {
            if seen.insert(next) {
                queue.push_back((next, depth + 1));
            }
        }
    }
    seen
}
fn geography(
    mem: &Memory,
    ctx: Context,
    army: usize,
    center: u32,
    radius: u32,
) -> Result<(
    Vec<Province>,
    Vec<(u32, u32)>,
    BTreeSet<u32>,
    GeographyMetrics,
)> {
    for (rva, prefix) in [
        (0x1a2280, "48 89 5c 24 08 48 89 6c 24 10 56 57 41 56 48 83"),
        (0x1a8d20, "48 89 5c 24 08 57 48 83 ec 20 48 8b da 48 8b f9"),
        (0x96f650, "48 89 5c 24 10 48 89 6c 24 18 48 89 74 24 20 48"),
    ] {
        mem.check(rva, prefix)?;
    }
    let vt = mem.ptr(army)?;
    if vt != mem.at(0x1c42540)
        || mem.ptr(vt + 0x120)? != mem.at(0x1a2280)
        || mem.ptr(vt + 0x138)? != mem.at(0x1a8d20)
    {
        return Err("Army geography ABI mismatch".into());
    }
    let (first, count) = province_array(mem, ctx)?;
    let (nodes, mut metrics) =
        read_geography_records(first, count, ctx.player, |address, size| {
            mem.bytes(address, size)
        })?;
    let origin_ptr = mem.ptr(army + 0xe8)?;
    let origin = mem.u32(origin_ptr + 0x20)?;
    if !nodes
        .get(origin as usize)
        .is_some_and(|n| n.address == origin_ptr && n.admissible())
        || !nodes.get(center as usize).is_some_and(Province::admissible)
    {
        return Err("Invalid land origin/center".into());
    }
    let topology: Vec<_> = nodes
        .iter()
        .filter(|n| n.admissible())
        .flat_map(|n| {
            n.edges.iter().filter_map(|e| {
                ((0..=2).contains(&e.kind) && nodes[e.to as usize].admissible())
                    .then_some((n.id, e.to))
            })
        })
        .collect();
    let mut relevant = radius_members(center, radius, &topology);
    relevant.insert(origin);
    let mut military = 0u64;
    let out_tag = &mut military as *mut u64 as usize;
    if mem.call(mem.at(0x1a8d20), &[army, out_tag])? != out_tag {
        return Err("Military getter ABI mismatch".into());
    }
    let mt = Tag::decode(military);
    if !mt.normal() || mem.u64(mem.ptr(ctx.countries + mt.index as usize * 8)? + 0x20)? != military
    {
        return Err("Military country mismatch".into());
    }
    let mut allowed = BTreeSet::new();
    for &id in &relevant {
        if mem.call(
            mem.at(0x1a2280),
            &[army, nodes[id as usize].address, 0, 0, 0, 0x2d2d2d, 0, 0, 0],
        )? as u8
            != 0
        {
            allowed.insert(id);
        }
    }
    if !allowed.contains(&origin) {
        return Err("No native access at army origin".into());
    }
    let mut edges = BTreeSet::new();
    for &id in &allowed {
        for edge in &nodes[id as usize].edges {
            if !(0..=2).contains(&edge.kind) || !allowed.contains(&edge.to) {
                continue;
            }
            if edge.kind == 1 {
                if edge.through != 0
                    && (edge.through < 0
                        || !nodes
                            .get(edge.through as usize)
                            .is_some_and(|n| !n.land && !n.lake))
                {
                    return Err("Invalid strait through province".into());
                }
                if mem.call(mem.at(0x96f650), &[military as usize, edge.address])? as u8 != 0 {
                    continue;
                }
            }
            edges.insert((id, edge.to));
        }
    }
    let mut final_tag = 0u64;
    let final_out = &mut final_tag as *mut u64 as usize;
    if mem.call(mem.at(0x1a8d20), &[army, final_out])? != final_out || final_tag != military {
        return Err("Military tag changed".into());
    }
    for n in &nodes {
        let pointers = mem.bytes(n.geometry + 0x168, 16)?;
        metrics.final_pointer_pair_reads += 1;
        if batch_u64(&pointers, 0)? as usize != n.adjacent
            || batch_u64(&pointers, 8)? as usize != n.adjacent_end
        {
            return Err("Adjacency storage changed".into());
        }
    }
    if context(mem)? != ctx {
        return Err("Geography context changed".into());
    }
    let edges: Vec<_> = edges.into_iter().collect();
    let members = radius_members(center, radius, &edges);
    Ok((nodes, edges, members, metrics))
}
#[derive(Clone, Debug, Serialize)]
struct Enemy {
    key: ArmyKey,
    province: u32,
    visible: bool,
    legally_attackable: bool,
}
#[derive(Clone, Debug, Serialize)]
struct ArmyKey {
    id: String,
    generation: String,
}
fn country(mem: &Memory, ctx: Context, t: Tag) -> Result<usize> {
    if !t.valid || t.index < 0 {
        return Err("Invalid country tag".into());
    }
    let p = mem.ptr(ctx.countries + t.index as usize * 8)?;
    if mem.u64(p + 0x20)? != t.value {
        return Err("Country/tag mismatch".into());
    }
    Ok(p)
}
fn hostile_controller(mem: &Memory, ctx: Context, t: Tag, special: &[i32; 3]) -> Result<bool> {
    if t.value == ctx.player {
        return Ok(false);
    }
    let c = country(mem, ctx, t)?;
    let count = mem.i32(c + 0x1554)?;
    if !(0..=32767).contains(&count) {
        return Err("Hostility table bound".into());
    }
    let entries = mem.ptr(c + 0x1548)?;
    if count > 0 {
        mem.readable(entries, count as usize * 16)?;
    }
    let player = Tag::decode(ctx.player);
    let mut hostile =
        special.contains(&(t.index as i32)) || special.contains(&(player.index as i32));
    for i in 0..count {
        let n = mem.i32(entries + i as usize * 16)?;
        if !(0..=32767).contains(&n) {
            return Err("Invalid hostility entry".into());
        }
        hostile |= n == player.index as i32;
    }
    Ok(hostile)
}
#[derive(Clone, Debug)]
struct UnitObservation {
    node: usize,
    next: usize,
    unit: usize,
    id: u64,
    tag: u64,
    retreat: bool,
    exile: bool,
    regiments: usize,
}
fn targets(
    mem: &Memory,
    ctx: Context,
    army: usize,
    nodes: &[Province],
    members: &BTreeSet<u32>,
) -> Result<(BTreeSet<u32>, Vec<Enemy>)> {
    mem.check(0xd54a60, "48 89 5c 24 08 48 89 74 24 10 57 48 83 ec 20 80")?;
    let special = [
        mem.i32(mem.at(0x233d8a4))?,
        mem.i32(mem.at(0x233d8d8))?,
        mem.i32(mem.at(0x233d8dc))?,
    ];
    if special.iter().any(|i| !(0..=32767).contains(i)) {
        return Err("Invalid special country indices".into());
    }
    let mut occupied = BTreeSet::new();
    let mut enemies = Vec::new();
    let mut seen = BTreeSet::new();
    let mut seen_ids = BTreeSet::new();
    for &id in members {
        let n = &nodes[id as usize];
        let p = n.address;
        let fog = (mem.u8(p + 0x958)?, mem.u8(p + 0x959)?);
        let hidden = fog.1 & 0x20 != 0 && fog.0 & 2 != 0;
        let owner = tag(mem, p + 0x468)?;
        let owned = owner.valid && owner.value == ctx.player;
        if owned != n.owned {
            return Err("Province ownership changed".into());
        }
        if owned && hidden {
            return Err("Owned province visibility inconsistent".into());
        }
        let controller = if owned {
            Some(tag(mem, p + 0x470)?)
        } else {
            None
        };
        if let Some(c) = controller {
            if hostile_controller(mem, ctx, c, &special)? {
                occupied.insert(id);
            }
        }
        if hidden {
            continue;
        } // Never read p+350 or hidden army identities.
        let head = mem.ptr(p + 0x350)?;
        let mut node = head;
        let mut observed = Vec::new();
        while node != 0 {
            if seen.len() >= MAX_UNITS || !seen.insert(node) {
                return Err("Visible list cycle/bound".into());
            }
            let unit = mem.ptr(node)?;
            let next = mem.ptr(node + 0x10)?;
            let vt = mem.ptr(unit)?;
            if vt == mem.at(0x1cca7e0) {
                node = next;
                continue;
            }
            if vt != mem.at(0x1c42540) || mem.ptr(unit + 0xe8)? != p {
                return Err("Visible land unit class/location".into());
            }
            let ut = tag(mem, unit + 0xd0)?;
            country(mem, ctx, ut)?;
            let uid = mem.u64(unit + 0x20)?;
            if uid == 0 || !seen_ids.insert(uid) {
                return Err("Invalid/duplicate visible ID".into());
            }
            let regiments = span(
                mem,
                mem.ptr(unit + 0x30)?,
                mem.ptr(unit + 0x38)?,
                8,
                MAX_UNITS,
            )?;
            let retreat = mem.u8(unit + 0x203)? != 0 || mem.u8(unit + 0x204)? != 0;
            let exile =
                ut.kind != 7 && !special.contains(&(ut.index as i32)) && mem.u8(unit + 0x207)? != 0;
            if unit != army
                && regiments > 0
                && !retreat
                && !exile
                && mem.call(mem.at(0xd54a60), &[army, unit])? as u8 != 0
            {
                enemies.push(Enemy {
                    key: ArmyKey {
                        id: uid.to_string(),
                        generation: "0".into(),
                    },
                    province: id,
                    visible: true,
                    legally_attackable: true,
                });
            }
            observed.push(UnitObservation {
                node,
                next,
                unit,
                id: uid,
                tag: ut.value,
                retreat,
                exile,
                regiments,
            });
            node = next;
        }
        if (mem.u8(p + 0x958)?, mem.u8(p + 0x959)?) != fog
            || mem.ptr(p + 0x350)? != head
            || mem.u64(p + 0x468)? != owner.value
            || controller.is_some_and(|c| mem.u64(p + 0x470).ok() != Some(c.value))
        {
            return Err("Visible province changed".into());
        }
        for u in observed {
            let ut = Tag::decode(u.tag);
            if mem.ptr(u.node)? != u.unit
                || mem.ptr(u.node + 0x10)? != u.next
                || mem.u64(u.unit + 0x20)? != u.id
                || mem.ptr(u.unit)? != mem.at(0x1c42540)
                || mem.ptr(u.unit + 0xe8)? != p
                || mem.u64(u.unit + 0xd0)? != u.tag
                || (mem.u8(u.unit + 0x203)? != 0 || mem.u8(u.unit + 0x204)? != 0) != u.retreat
                || (ut.kind != 7
                    && !special.contains(&(ut.index as i32))
                    && mem.u8(u.unit + 0x207)? != 0)
                    != u.exile
                || span(
                    mem,
                    mem.ptr(u.unit + 0x30)?,
                    mem.ptr(u.unit + 0x38)?,
                    8,
                    MAX_UNITS,
                )? != u.regiments
            {
                return Err("Visible unit changed".into());
            }
        }
    }
    Ok((occupied, enemies))
}

/// Geographic preview is valid while paused and does not read enemy or FOW data.
/// The caller must invoke this from its already verified game-thread UI callback.
pub fn scope(mem: &Memory, army: usize, center: u32, radius: u32) -> Result<Value> {
    if center == 0 || radius > 1_000_000 {
        return Err("Invalid preview scope".into());
    }
    let ctx = context(mem)?;
    let id = mem.u64(army + 0x20)?;
    resolve_army(mem, id, army)?;
    let (_, edges, members, metrics) = geography(mem, ctx, army, center, radius)?;
    resolve_army(mem, id, army)?;
    Ok(
        json!({"geography_complete":true,"armyId":id.to_string(),"world":ctx.world,"day":ctx.day,
        "center":center,"radius":radius,"range":members,"range_edges":edges,"geography_metrics":metrics}),
    )
}

/// Complete only for this bounded regional decision. `fresh` must compare the
/// proof against the currently completed native FOW epoch, not a cached boolean.
pub fn snapshot<F: Fn() -> Result<()>>(
    mem: &Memory,
    request: &SnapshotRequest,
    fresh: F,
) -> Result<Value> {
    let start = Instant::now();
    if request.center == 0 || request.radius > 1_000_000 || request.snapshot_id == 0 {
        return Err("Invalid snapshot request".into());
    }
    fresh()?;
    let ctx = validate_fow(mem, &request.fow)?;
    resolve_army(mem, request.army_id, request.army)?;
    let before = crate::orders::inspect(mem, request.army, request.army_id, request.fow.ui_thread)?;
    let t = Instant::now();
    let (nodes, edges, members, geography_metrics) =
        geography(mem, ctx, request.army, request.center, request.radius)?;
    let geo_ms = t.elapsed().as_millis();
    fresh()?;
    validate_fow(mem, &request.fow)?;
    let t = Instant::now();
    let (occupied, enemies) = targets(mem, ctx, request.army, &nodes, &members)?;
    let target_ms = t.elapsed().as_millis();
    let mut goals = BTreeSet::from([request.center, before.origin]);
    goals.extend(enemies.iter().map(|e| e.province));
    goals.extend(occupied.iter().copied());
    if let Some(id) = request.current_target {
        goals.insert(id);
    }
    if goals.len() > 256 {
        return Err("Too many native route goals".into());
    }
    let mut routes = crate::orders::Routes::new(mem)?;
    let t = Instant::now();
    let mut steps = BTreeMap::new();
    for goal in goals {
        fresh()?;
        validate_fow(mem, &request.fow)?;
        if let Some(hops) = routes.distance(
            mem,
            request.army,
            request.army_id,
            request.fow.ui_thread,
            goal,
        )? {
            steps.insert(goal.to_string(), hops);
        }
    }
    let route_ms = t.elapsed().as_millis();
    fresh()?;
    validate_fow(mem, &request.fow)?;
    resolve_army(mem, request.army_id, request.army)?;
    if context(mem)? != ctx
        || crate::orders::inspect(mem, request.army, request.army_id, request.fow.ui_thread)?
            != before
    {
        return Err("Snapshot context changed".into());
    }
    if start.elapsed().as_secs_f64() > 5.0 {
        return Err("Snapshot deadline exceeded".into());
    }
    let provinces:Vec<_>=nodes.iter().filter(|p|p.admissible()).map(|p|json!({"id":p.id,"owned_by_player":p.owned,"occupied_by_hostile":occupied.contains(&p.id)})).collect();
    let snapshot = json!({"session_id":request.fow.session_id,"snapshot_id":request.snapshot_id.to_string(),"day":ctx.day,
        "complete":true,"paused":false,"army":{"key":{"id":request.army_id.to_string(),"generation":request.generation.to_string()},
        "province":before.origin,"destination":before.path.ids.last(),"in_battle":false,"retreating":false,"movement_locked":false,"can_accept_orders":true},
        "provinces":provinces,"range_edges":edges,"enemies":enemies,
        "routes":{"snapshot_id":request.snapshot_id.to_string(),"complete":true,"path_context":format!("native:{}:{}:{}:{}",ctx.world,ctx.day,request.army_id,request.snapshot_id),"steps":steps}});
    Ok(
        json!({"snapshot_complete":true,"snapshot":snapshot,"range":members,"evidence":{"timing_ms":{"geography":geo_ms,"targets":target_ms,"routes":route_ms,"total":start.elapsed().as_millis()},
        "fow":request.fow,"geography_metrics":geography_metrics,"generation":"Full native ID scoped to session; intra-session ID reuse unverified","route_admissibility":"Selected native route must contain only admissible land; alternatives not searched","scope_provinces":members.len()}}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn topology_fixture() -> (usize, u64, BTreeMap<usize, Vec<u8>>) {
        let first = 0x10000;
        let player = 0x0100000100534143u64;
        let mut records = BTreeMap::new();
        for id in 0..3usize {
            let geometry = 0x40000 + id * 0x1000;
            let adjacent = 0x50000 + id * 0x1000;
            let mut header = vec![0; 16];
            header[..4].copy_from_slice(&(id as u32).to_le_bytes());
            header[8..].copy_from_slice(&(geometry as u64).to_le_bytes());
            records.insert(first + id * PROVINCE_STRIDE + 0x20, header);
            let mut fields = vec![0; 0xe0];
            fields[..4].copy_from_slice(&(id as u32).to_le_bytes());
            if id == 1 {
                fields[0x18..0x20].copy_from_slice(&(adjacent as u64).to_le_bytes());
                fields[0x20..0x28].copy_from_slice(&((adjacent + 0x24) as u64).to_le_bytes());
                let mut edge = vec![0; 0x24];
                edge[..4].copy_from_slice(&2u32.to_le_bytes());
                edge[4..8].copy_from_slice(&1u32.to_le_bytes());
                edge[8..12].copy_from_slice(&0i32.to_le_bytes());
                edge[0x1c..0x20].copy_from_slice(&1i32.to_le_bytes());
                records.insert(adjacent, edge);
            }
            fields[0xd8] = if id == 0 { 0x10 } else { 8 };
            fields[0xd9] = if id == 2 { 8 } else { 0 };
            records.insert(geometry + 0x150, fields);
            records.insert(
                first + id * PROVINCE_STRIDE + 0x468,
                player.to_le_bytes().to_vec(),
            );
        }
        (first, player, records)
    }
    #[test]
    fn topology_batches_keep_layout_and_never_read_hidden_province_fields() {
        let (first, player, records) = topology_fixture();
        let mut calls = Vec::new();
        let (nodes, metrics) = read_geography_records(first, 3, player, |address, size| {
            calls.push((address, size));
            let bytes = records.get(&address).ok_or("Unexpected read address")?;
            if bytes.len() != size {
                return Err("Unexpected read length".into());
            }
            Ok(bytes.clone())
        })
        .unwrap();
        assert_eq!(metrics.scan_read_calls, 10); // Three records per province, one adjacency array.
        assert_eq!(metrics.adjacency_count, 1);
        assert_eq!(metrics.scan_read_bytes, 3 * (16 + 0xe0 + 8) + 0x24);
        assert_eq!(calls.len(), metrics.scan_read_calls);
        assert!(nodes[0].lake && !nodes[0].land);
        assert!(nodes[1].admissible() && nodes[1].owned);
        assert!(nodes[2].land && nodes[2].impassable && !nodes[2].admissible());
        assert_eq!(
            nodes[1].edges,
            vec![Edge {
                to: 2,
                through: 0,
                kind: 1,
                address: 0x51000
            }]
        );
        for id in 0..3usize {
            for offset in [0x350, 0x470, 0x958] {
                let forbidden = first + id * PROVINCE_STRIDE + offset;
                assert!(calls
                    .iter()
                    .all(|&(address, size)| forbidden < address || forbidden >= address + size));
            }
        }
    }
    #[test]
    fn topology_batches_reject_corruption_and_truncated_reads() {
        let (first, player, records) = topology_fixture();
        for (address, offset, replacement) in [
            (first + 0x20, 0, 9u32.to_le_bytes().to_vec()),
            (0x40150, 0, 9u32.to_le_bytes().to_vec()),
            (0x41150, 0x20, 0x51025u64.to_le_bytes().to_vec()),
            (0x51000, 4, 2u32.to_le_bytes().to_vec()),
            (0x51000, 0, 3u32.to_le_bytes().to_vec()),
            (0x51000, 0, 1u32.to_le_bytes().to_vec()),
            (0x51000, 0x1c, 5u32.to_le_bytes().to_vec()),
        ] {
            let mut damaged = records.clone();
            let bytes = damaged.get_mut(&address).unwrap();
            bytes[offset..offset + replacement.len()].copy_from_slice(&replacement);
            assert!(read_geography_records(first, 3, player, |a, _| Ok(damaged
                .get(&a)
                .ok_or("Unexpected read")?
                .clone()))
            .is_err());
        }
        for truncated in [first + 0x20, 0x40150, 0x51000, first + 0x468] {
            assert!(read_geography_records(first, 3, player, |a, _| {
                let mut bytes = records.get(&a).ok_or("Unexpected read")?.clone();
                if a == truncated {
                    bytes.pop();
                }
                Ok(bytes)
            })
            .is_err());
        }
        assert!(batch_u64(&[], usize::MAX).is_err());
        assert!(decode_edges(&[0; 1], 0, 3, 0).is_err());
    }
    #[test]
    fn topology_is_reread_on_every_operation() {
        let (first, player, mut records) = topology_fixture();
        let (before, _) = read_geography_records(first, 3, player, |a, _| {
            Ok(records.get(&a).ok_or("Unexpected read")?.clone())
        })
        .unwrap();
        records
            .get_mut(&(first + PROVINCE_STRIDE + 0x468))
            .unwrap()
            .fill(0);
        records.get_mut(&0x41150).unwrap()[0xd9] = 8;
        records.get_mut(&0x51000).unwrap()[0x1c..0x20].copy_from_slice(&2i32.to_le_bytes());
        let (after, _) = read_geography_records(first, 3, player, |a, _| {
            Ok(records.get(&a).ok_or("Unexpected read")?.clone())
        })
        .unwrap();
        assert!(before[1].owned && before[1].admissible());
        assert!(!after[1].owned && !after[1].admissible());
        assert_eq!(after[1].edges[0].kind, 2);
        assert_eq!(after[1].edges[0].address, before[1].edges[0].address);
    }
    struct Fixture {
        mem: Memory,
        blocks: Vec<Vec<u8>>,
        world: usize,
        country: usize,
        army: usize,
        node: usize,
        tag: u64,
    }
    impl Fixture {
        fn alloc(blocks: &mut Vec<Vec<u8>>, size: usize) -> usize {
            let mut b = vec![0; size];
            let p = b.as_mut_ptr() as usize;
            blocks.push(b);
            p
        }
        fn new() -> Self {
            let mut blocks = Vec::new();
            let base = Self::alloc(&mut blocks, 0x2341000);
            let mem = Memory { base };
            let world = Self::alloc(&mut blocks, 0x2400);
            let manager = Self::alloc(&mut blocks, 0x120);
            let countries = Self::alloc(&mut blocks, 32);
            let country = Self::alloc(&mut blocks, 0x1560);
            let army = Self::alloc(&mut blocks, 0x240);
            let node = Self::alloc(&mut blocks, 0x18);
            let tag = 0x0100000100534143u64;
            for (p, v) in [
                (mem.at(0x233fe78), world as u64),
                (mem.at(0x233d8d0), manager as u64),
                (manager + 0x118, countries as u64),
                (countries + 8, country as u64),
                (country + 0x20, tag),
                (world + 0x1e60, tag),
                (country + 0xd18, node as u64),
                (node, army as u64),
                (army, mem.at(0x1c42540) as u64),
                (army + 0x20, 0xfedcba9800000036),
                (army + 0xd0, tag),
            ] {
                mem.write(p, &v.to_le_bytes()).unwrap();
            }
            mem.write(world + 0x1dd0, &123i32.to_le_bytes()).unwrap();
            Self {
                mem,
                blocks,
                world,
                country,
                army,
                node,
                tag,
            }
        }
        fn put64(&self, p: usize, v: u64) {
            self.mem.write(p, &v.to_le_bytes()).unwrap();
        }
    }
    #[test]
    fn range_is_hops_and_does_not_model_forts() {
        let e = [(1, 2), (2, 3), (1, 4), (4, 5), (5, 3)];
        assert_eq!(radius_members(1, 2, &e), BTreeSet::from([1, 2, 3, 4, 5]));
    }
    #[test]
    fn access_and_strait_removed_edges_are_respected() {
        let topology = [(1, 2), (2, 3), (1, 4), (4, 3)];
        let legal = [(1, 4), (4, 3)];
        assert!(radius_members(1, 2, &legal).is_subset(&radius_members(1, 2, &topology)));
        assert!(!radius_members(1, 1, &legal).contains(&2));
    }
    #[test]
    fn radius_zero_and_directed_edges() {
        assert_eq!(radius_members(2, 0, &[(2, 3)]), BTreeSet::from([2]));
        assert_eq!(radius_members(3, 5, &[(2, 3)]), BTreeSet::from([3]));
    }
    #[test]
    fn full_country_tag_and_signed_index() {
        let t = Tag::decode(0x0100ffff00534143);
        assert_eq!(t.index, -1);
        assert!(!t.normal());
        assert_eq!(t.value, 0x0100ffff00534143);
    }
    #[test]
    fn roster_keeps_full_id_and_rejects_cycle_and_owner_change() {
        let f = Fixture::new();
        let r = own_roster(&f.mem).unwrap();
        assert_eq!(r[0].id, 0xfedcba9800000036);
        assert_eq!(r[0].address, f.army);
        assert!(r[0].land);
        f.put64(f.node + 0x10, f.node as u64);
        assert!(own_roster(&f.mem).unwrap_err().contains("cycle"));
        f.put64(f.node + 0x10, 0);
        f.put64(f.army + 0xd0, 0x0100000200465241);
        assert!(own_roster(&f.mem).is_err());
    }
    #[test]
    fn daily_update_and_stale_fow_rejected() {
        let f = Fixture::new();
        let mut proof = FowProof {
            session_id: "test".into(),
            world: f.world,
            day: 123,
            player: f.tag,
            epoch: 1,
            revision: 1,
            ui_thread: current_thread(),
        };
        validate_fow(&f.mem, &proof).unwrap();
        proof.day = 124;
        assert!(validate_fow(&f.mem, &proof).is_err());
        f.mem.write(f.world + 0x1e10, &[1]).unwrap();
        assert!(context(&f.mem).is_err());
    }
    #[test]
    fn target_scope_never_dereferences_hidden_list_or_outside_controller() {
        let mut f = Fixture::new();
        let hidden = Fixture::alloc(&mut f.blocks, 0x960);
        let own = Fixture::alloc(&mut f.blocks, 0x960);
        let outside = 1usize;
        // Native hostile function is prefix-verified but never called: hidden
        // unit list deliberately contains an unreadable address and own is empty.
        let prefix = [
            0x48, 0x89, 0x5c, 0x24, 0x08, 0x48, 0x89, 0x74, 0x24, 0x10, 0x57, 0x48, 0x83, 0xec,
            0x20, 0x80,
        ];
        f.mem.write(f.mem.at(0xd54a60), &prefix).unwrap();
        f.put64(hidden + 0x468, 0x0100000200465241);
        f.put64(hidden + 0x350, 1);
        f.mem.write(hidden + 0x958, &[2, 0x20]).unwrap();
        f.put64(own + 0x468, f.tag);
        f.put64(own + 0x470, f.tag);
        let make = |id, address, owned| Province {
            id,
            address,
            geometry: 0,
            land: true,
            lake: false,
            impassable: false,
            owned,
            adjacent: 0,
            adjacent_end: 0,
            edges: vec![],
        };
        let nodes = vec![
            make(0, 0, false),
            make(1, hidden, false),
            make(2, own, true),
            make(3, outside, true),
        ];
        let (occupation, enemies) = targets(
            &f.mem,
            context(&f.mem).unwrap(),
            f.army,
            &nodes,
            &BTreeSet::from([1, 2]),
        )
        .unwrap();
        assert!(occupation.is_empty());
        assert!(enemies.is_empty());
    }
    #[test]
    fn native_snapshot_has_no_ship_roster_fallback() {
        let f = Fixture::new();
        f.put64(f.army, f.mem.at(0x1cca7e0) as u64);
        assert!(!own_roster(&f.mem).unwrap()[0].land);
        assert!(resolve_army(&f.mem, 0xfedcba9800000036, f.army).is_err());
        assert_eq!(f.mem.u64(f.country + 0x20).unwrap(), f.tag);
    }
}
