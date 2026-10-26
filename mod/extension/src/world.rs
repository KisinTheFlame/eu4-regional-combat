//! Builds the decision core's world snapshot from EU4 Harmony capabilities.
//! Same content as the 0.3 native adapter's `world::snapshot`: geographic
//! range under the army's access rights, own provinces under hostile
//! occupation, visible attackable enemies, and the game's own routes.
use eu4_harmony_sdk::{ArmyId, Game, Neighbor, Province, ProvinceId, Status};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};

pub type Result<T> = std::result::Result<T, String>;

fn sdk<T>(r: eu4_harmony_sdk::Result<T>) -> Result<T> {
    r.map_err(|e| e.to_string())
}

/// Static land adjacency, cached for one session.
#[derive(Default)]
pub struct Topology {
    neighbors: HashMap<ProvinceId, Vec<Neighbor>>,
}

impl Topology {
    pub fn clear(&mut self) {
        self.neighbors.clear();
    }

    fn neighbors(&mut self, game: &mut Game, id: ProvinceId) -> Result<&[Neighbor]> {
        if !self.neighbors.contains_key(&id) {
            let n = sdk(game.province_neighbors(id))?;
            self.neighbors.insert(id, n);
        }
        Ok(&self.neighbors[&id])
    }
}

/// Provinces within `radius` land steps of `center` over `edges`.
pub fn radius_members(center: ProvinceId, radius: u32, edges: &BTreeSet<(ProvinceId, ProvinceId)>) -> BTreeSet<ProvinceId> {
    let mut adjacency: BTreeMap<ProvinceId, Vec<ProvinceId>> = BTreeMap::new();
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

/// Range around `center` the army may cross by land, ignoring forts:
/// the edges among enterable provinces (open straits only) and the members.
pub fn range(
    game: &mut Game,
    topology: &mut Topology,
    provinces: &[Province],
    army: ArmyId,
    origin: ProvinceId,
    center: ProvinceId,
    radius: u32,
) -> Result<(BTreeSet<(ProvinceId, ProvinceId)>, BTreeSet<ProvinceId>)> {
    let passable = |id: ProvinceId| provinces.get(id as usize).is_some_and(Province::passable_land);
    if !passable(center) || !passable(origin) {
        return Err("center or army location is not passable land".into());
    }
    // Provinces geographically within the radius bound the access queries.
    let mut relevant = BTreeSet::from([center]);
    let mut queue = VecDeque::from([(center, 0)]);
    while let Some((id, depth)) = queue.pop_front() {
        if depth >= radius {
            continue;
        }
        for n in topology.neighbors(game, id)?.to_vec() {
            if relevant.insert(n.to) {
                queue.push_back((n.to, depth + 1));
            }
        }
    }
    relevant.insert(origin);
    let mut allowed = BTreeSet::new();
    for &id in &relevant {
        if sdk(game.army_can_enter(army, id))? {
            allowed.insert(id);
        }
    }
    if !allowed.contains(&origin) {
        return Err("the army may not stand where it is".into());
    }
    let mut edges = BTreeSet::new();
    for &id in &allowed {
        for n in topology.neighbors(game, id)?.to_vec() {
            if !allowed.contains(&n.to) {
                continue;
            }
            if n.strait && !sdk(game.army_strait_open(army, id, n.to))? {
                continue;
            }
            edges.insert((id, n.to));
        }
    }
    let members = radius_members(center, radius, &edges);
    Ok((edges, members))
}

pub struct Snapshot {
    pub value: Value,
    pub range: BTreeSet<ProvinceId>,
}

/// Everything the decision core needs for one army, or why it cannot decide now.
#[allow(clippy::too_many_arguments)]
pub fn snapshot(
    game: &mut Game,
    topology: &mut Topology,
    session_id: &str,
    snapshot_id: u64,
    army: ArmyId,
    generation: u64,
    center: ProvinceId,
    radius: u32,
    current_target: Option<ProvinceId>,
) -> Result<Snapshot> {
    let session = sdk(game.session())?;
    if session.paused {
        return Err("paused".into());
    }
    if !session.visibility_current {
        return Err("visibility not current".into());
    }
    let me = sdk(game.army(army))?;
    if !me.can_take_orders() {
        return Err(format!("army cannot take orders now: {me:?}"));
    }
    let provinces = sdk(game.provinces())?;
    let (edges, members) = range(game, topology, &provinces, army, me.province, center, radius)?;
    let player = session.player;
    let owned: BTreeSet<ProvinceId> = provinces.iter().filter(|p| p.passable_land() && p.owner == Some(player)).map(|p| p.id).collect();
    let mut occupied = BTreeSet::new();
    let mut enemies = Vec::new();
    for &id in &members {
        let p = provinces[id as usize];
        if owned.contains(&id) {
            if let Some(controller) = p.controller.filter(|&c| c != player) {
                if sdk(game.countries_hostile(controller, player))? {
                    occupied.insert(id);
                }
            }
        }
        if !p.visible {
            continue;
        }
        for other in sdk(game.province_armies(id))? {
            if other.id == army || other.regiments == 0 || other.retreating || other.exiled {
                continue;
            }
            if sdk(game.army_can_attack(army, other.id, id))? {
                enemies.push(json!({"key":{"id":other.id.0.to_string(),"generation":"0"},"province":id,"visible":true,"legally_attackable":true}));
            }
        }
    }
    let mut goals = BTreeSet::from([center, me.province]);
    goals.extend(enemies.iter().filter_map(|e| e["province"].as_u64().map(|p| p as u32)));
    goals.extend(occupied.iter().copied());
    goals.extend(current_target);
    if goals.len() > 256 {
        return Err("too many route goals".into());
    }
    let mut steps = serde_json::Map::new();
    for goal in goals {
        match game.find_route(army, goal) {
            // A route through sea, lakes or wasteland would need transports; skip it.
            Ok(Some(route)) if route.iter().all(|&p| provinces.get(p as usize).is_some_and(Province::passable_land)) => {
                steps.insert(goal.to_string(), json!(route.len()));
            }
            Ok(_) => {}
            Err(e) if e.status == Status::NotReady => return Err(e.to_string()),
            Err(e) => return Err(format!("route to {goal}: {e}")),
        }
    }
    let route = sdk(game.army_route(army))?;
    let province_rows: Vec<Value> = provinces
        .iter()
        .filter(|p| p.passable_land())
        .map(|p| json!({"id":p.id,"owned_by_player":owned.contains(&p.id),"occupied_by_hostile":occupied.contains(&p.id)}))
        .collect();
    let value = json!({
        "session_id": session_id,
        "snapshot_id": snapshot_id.to_string(),
        "day": session.date,
        "complete": true,
        "paused": false,
        "army": {
            "key": {"id": army.0.to_string(), "generation": generation.to_string()},
            "province": me.province,
            "destination": route.last(),
            "in_battle": false,
            "retreating": false,
            "movement_locked": false,
            "can_accept_orders": true
        },
        "provinces": province_rows,
        "range_edges": edges.iter().map(|&(a, b)| json!([a, b])).collect::<Vec<_>>(),
        "enemies": enemies,
        "routes": {
            "snapshot_id": snapshot_id.to_string(),
            "complete": true,
            "path_context": format!("harmony:{session_id}:{}:{}:{snapshot_id}", session.date, army.0),
            "steps": steps
        }
    });
    Ok(Snapshot { value, range: members })
}

/// A move chosen on `before` may only go ahead if `after` still justifies it:
/// the same visible enemy still stands there in range, or the province is
/// still an own province under hostile occupation, or it is the center.
pub fn target_valid(before: &Snapshot, after: &Snapshot, destination: ProvinceId, center: ProvinceId) -> bool {
    if destination == center {
        return true;
    }
    if !after.range.contains(&destination) {
        return false;
    }
    let lost = |s: &Value| {
        s["provinces"].as_array().is_some_and(|p| {
            p.iter().any(|v| v["id"].as_u64() == Some(destination as u64) && v["owned_by_player"] == true && v["occupied_by_hostile"] == true)
        })
    };
    if lost(&before.value) && lost(&after.value) {
        return true;
    }
    let enemies_at = |s: &Value| -> BTreeSet<String> {
        s["enemies"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|e| e["province"].as_u64() == Some(destination as u64) && e["visible"] == true && e["legally_attackable"] == true)
            .filter_map(|e| e["key"]["id"].as_str().map(str::to_string))
            .collect()
    };
    !enemies_at(&before.value).is_disjoint(&enemies_at(&after.value))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snap(enemy: &str, province: u32, range: &[u32]) -> Snapshot {
        Snapshot {
            value: json!({"provinces":[],"enemies":[{"key":{"id":enemy,"generation":"0"},"province":province,"visible":true,"legally_attackable":true}]}),
            range: range.iter().copied().collect(),
        }
    }

    #[test]
    fn moved_replaced_or_outside_enemy_does_not_justify_the_old_order() {
        let before = snap("9001", 5, &[4, 5, 6]);
        assert!(target_valid(&before, &before, 5, 4));
        assert!(!target_valid(&before, &snap("9001", 6, &[4, 5, 6]), 5, 4));
        assert!(!target_valid(&before, &snap("9002", 5, &[4, 5, 6]), 5, 4));
        assert!(!target_valid(&before, &snap("9001", 5, &[4, 6]), 5, 4));
        assert!(target_valid(&before, &snap("9002", 6, &[4]), 4, 4));
    }

    #[test]
    fn radius_counts_land_steps() {
        let edges: BTreeSet<_> = [(1, 2), (2, 1), (2, 3), (3, 2), (3, 4), (4, 3)].into_iter().collect();
        assert_eq!(radius_members(1, 0, &edges), BTreeSet::from([1]));
        assert_eq!(radius_members(1, 2, &edges), BTreeSet::from([1, 2, 3]));
    }
}
