//! Regional automatic combat, as an EU4 Harmony extension.
//!
//! The player enables a task on an own land army with the toggle button; the
//! army's location then becomes the fixed center of a range (default radius 5
//! land steps). Each game day the C++ decision core chooses: attack a visible
//! enemy in range, recover an own province under hostile occupation, or return
//! to the center. Right-click opens the radius editor with a map preview.
//! A manual order or a lost battle turns the task off.
//!
//! Texts are in `../eu4-harmony/localisation/`; EU4 Harmony shows them in the
//! player's language.
pub mod core;
pub mod world;

use crate::core::Core;
use eu4_harmony_sdk::{export_extension, log, ArmyId, Click, Extension, Game, MapColor, ProvinceId, RouteSource};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

pub type Result<T> = std::result::Result<T, String>;

pub const DEFAULT_RADIUS: u32 = 5;
pub const MAX_RADIUS: u32 = 1_000_000;
const RETRY: Duration = Duration::from_millis(250);

const RANGE_COLOR: [u8; 4] = [20, 75, 255, 255];
const CENTER_COLOR: [u8; 4] = [255, 200, 0, 255];
const SETTINGS: [&str; 7] = ["settings_background", "settings_title", "settings_radius", "settings_minus", "settings_plus", "settings_apply", "settings_cancel"];

/// What is stored with a save.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Saved {
    pub armies: Vec<SavedArmy>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedArmy {
    pub army: ArmyId,
    pub enabled: bool,
    pub center: ProvinceId,
    pub radius: u32,
}

struct Task {
    army: ArmyId,
    generation: u64,
    enabled: bool,
    /// Turned off by the player while our order is still running: stop it.
    stop: bool,
    center: ProvinceId,
    radius: u32,
    core: Option<Core>,
    /// Day of the last decision.
    decided: Option<i32>,
    retry_at: Instant,
    current_target: Option<ProvinceId>,
    last_error: Option<String>,
}

impl Task {
    fn new(army: ArmyId, generation: u64, center: ProvinceId, radius: u32, enabled: bool) -> Self {
        Self { army, generation, enabled, stop: false, center, radius, core: None, decided: None, retry_at: Instant::now(), current_target: None, last_error: None }
    }

    fn turn_off(&mut self, reason: &str) {
        if self.enabled || self.stop {
            log!("army {} task off: {reason}", self.army.0);
        }
        self.enabled = false;
        self.stop = false;
        self.core = None;
        self.current_target = None;
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Draft {
    army: ArmyId,
    center: ProvinceId,
    radius: u32,
}

/// What the map shows: (army, center, radius).
type Preview = Option<(ArmyId, ProvinceId, u32)>;

pub struct RegionalCombat {
    tasks: BTreeMap<ArmyId, Task>,
    generation: u64,
    session: u64,
    serial: u64,
    cursor: Option<ArmyId>,
    topology: world::Topology,
    selected: Option<ArmyId>,
    draft: Option<Draft>,
    painted: Preview,
    preview_retry: Option<Instant>,
}

impl Default for RegionalCombat {
    fn default() -> Self {
        Self {
            tasks: BTreeMap::new(),
            generation: 0,
            session: 0,
            serial: 0,
            cursor: None,
            topology: Default::default(),
            selected: None,
            draft: None,
            painted: None,
            preview_retry: None,
        }
    }
}

pub fn adjust_radius(radius: u32, click: Click, plus: bool) -> u32 {
    let step = if click.ctrl {
        10
    } else if click.shift {
        5
    } else {
        1
    };
    if plus {
        radius.saturating_add(step).min(MAX_RADIUS)
    } else {
        radius.saturating_sub(step)
    }
}

impl RegionalCombat {
    fn session_id(&self) -> String {
        format!("regional-combat/{}", self.session)
    }

    fn save(&self, game: &mut Game) {
        let saved = Saved {
            armies: self.tasks.values().map(|t| SavedArmy { army: t.army, enabled: t.enabled, center: t.center, radius: t.radius }).collect(),
        };
        if let Err(e) = game.set_save_data(&saved) {
            log!("cannot store settings: {e}");
        }
    }

    fn task_mut(&mut self, army: ArmyId, center: ProvinceId) -> &mut Task {
        if !self.tasks.contains_key(&army) {
            self.generation += 1;
            self.tasks.insert(army, Task::new(army, self.generation, center, DEFAULT_RADIUS, false));
        }
        self.tasks.get_mut(&army).unwrap()
    }

    fn toggle(&mut self, game: &mut Game, army: ArmyId) {
        let Ok(a) = game.army(army) else { return };
        self.draft = None;
        let task = self.task_mut(army, a.province);
        if task.enabled {
            // Cancel only an order this task gave; the decision core issues the stop.
            task.stop = a.route_source == RouteSource::Own;
            task.enabled = false;
            task.decided = None;
            log!("army {} task off (toggle){}", army.0, if task.stop { ", stopping its order" } else { "" });
        } else {
            task.enabled = true;
            task.stop = false;
            task.center = a.province;
            task.core = None;
            task.decided = None;
            task.retry_at = Instant::now();
            log!("army {} task on: center {} radius {}", army.0, task.center, task.radius);
        }
        self.save(game);
    }

    fn open_settings(&mut self, game: &mut Game, army: ArmyId) {
        let Ok(a) = game.army(army) else { return };
        let (center, radius) = match self.tasks.get(&army) {
            Some(t) if t.enabled => (t.center, t.radius),
            Some(t) => (a.province, t.radius),
            None => (a.province, DEFAULT_RADIUS),
        };
        self.draft = Some(Draft { army, center, radius });
    }

    fn apply_settings(&mut self, game: &mut Game) {
        let Some(d) = self.draft.take() else { return };
        let task = self.task_mut(d.army, d.center);
        task.radius = d.radius;
        task.decided = None;
        log!("army {} radius {}", d.army.0, d.radius);
        self.save(game);
    }

    /// Shows the controls that fit the current selection.
    fn paint_ui(&mut self, game: &mut Game) {
        let selected = game.selected_army().ok().flatten();
        if selected != self.selected {
            self.selected = selected;
            if self.draft.is_some_and(|d| Some(d.army) != selected) {
                self.draft = None;
            }
        }
        let enabled = selected.and_then(|id| self.tasks.get(&id)).is_some_and(|t| t.enabled);
        let open = self.draft.is_some();
        let _ = game.set_visible("toggle", selected.is_some());
        let _ = game.set_visible("glow", enabled);
        for name in SETTINGS {
            let _ = game.set_visible(name, open);
        }
        if let Some(d) = self.draft {
            let title = game.text("RC_TITLE");
            let radius = game.text_with("RC_RADIUS", &[("RADIUS", &d.radius.to_string())]);
            let _ = game.set_text("settings_title", &title);
            let _ = game.set_text("settings_radius", &radius);
            let _ = game.set_enabled("settings_minus", d.radius > 0);
            let _ = game.set_enabled("settings_plus", d.radius < MAX_RADIUS);
        }
    }

    /// Keeps the map preview in line with the open editor or the selected task.
    fn preview(&mut self, game: &mut Game) {
        let wanted: Preview = match (self.draft, self.selected) {
            (Some(d), _) => Some((d.army, d.center, d.radius)),
            (None, Some(id)) => self.tasks.get(&id).filter(|t| t.enabled).map(|t| (id, t.center, t.radius)),
            _ => None,
        };
        if wanted == self.painted && self.preview_retry.is_none() {
            return;
        }
        if self.preview_retry.is_some_and(|t| t > Instant::now()) {
            return;
        }
        let result = match wanted {
            None => game.clear_map().map_err(|e| e.to_string()),
            Some((army, center, radius)) => (|| -> Result<()> {
                let a = game.army(army).map_err(|e| e.to_string())?;
                let provinces = game.provinces().map_err(|e| e.to_string())?;
                let (_, members) = world::range(game, &mut self.topology, &provinces, army, a.province, center, radius)?;
                let colors: Vec<MapColor> = members.iter().map(|&p| MapColor { province: p, rgba: if p == center { CENTER_COLOR } else { RANGE_COLOR } }).collect();
                game.paint_map(&colors).map_err(|e| e.to_string())
            })(),
        };
        match result {
            Ok(()) => {
                self.painted = wanted;
                self.preview_retry = None;
            }
            Err(e) => {
                log!("preview deferred: {e}");
                self.preview_retry = Some(Instant::now() + Duration::from_millis(500));
            }
        }
    }

    /// One decision for one army that has not decided today.
    fn step(&mut self, game: &mut Game) {
        let Ok(session) = game.session() else { return };
        if session.paused || !session.visibility_current {
            return;
        }
        let now = Instant::now();
        let due: Vec<ArmyId> = self.tasks.values().filter(|t| (t.enabled || t.stop) && t.decided != Some(session.date) && t.retry_at <= now).map(|t| t.army).collect();
        let Some(id) = due.iter().find(|&&id| Some(id) > self.cursor).or(due.first()).copied() else { return };
        self.cursor = Some(id);
        let mut task = self.tasks.remove(&id).unwrap();
        match game.army(id) {
            Ok(a) if a.land => {}
            _ => {
                log!("army {} is gone; task dropped", id.0);
                self.save(game);
                return;
            }
        }
        let result = self.run(game, &mut task, session.date);
        match result {
            Ok(()) => task.last_error = None,
            Err(e) => {
                task.retry_at = Instant::now() + RETRY;
                if task.last_error.as_ref() != Some(&e) {
                    log!("army {} deferred: {e}", id.0);
                    task.last_error = Some(e);
                }
            }
        }
        self.tasks.insert(id, task);
    }

    fn snapshot(&mut self, game: &mut Game, task: &Task, target: Option<ProvinceId>) -> Result<world::Snapshot> {
        self.serial += 1;
        let session_id = self.session_id();
        world::snapshot(game, &mut self.topology, &session_id, self.serial, task.army, task.generation, task.center, task.radius, target)
    }

    fn run(&mut self, game: &mut Game, task: &mut Task, date: i32) -> Result<()> {
        if task.stop && game.army_route(task.army).map_err(|e| e.to_string())?.is_empty() {
            task.stop = false;
            task.core = None;
            return Ok(());
        }
        let before = self.snapshot(game, task, task.current_target)?;
        let w = &before.value;
        if task.core.is_none() {
            let mut core = Core::new(task.army.0, task.generation)?;
            core.bind(w, task.center, task.radius as i32, task.enabled || task.stop)?;
            task.core = Some(core);
        }
        let core = task.core.as_mut().unwrap();
        let config = core.config()?;
        if task.enabled && (!config.enabled || config.center != task.center) {
            core.bind(w, task.center, task.radius as i32, true)?;
        }
        if config.radius != task.radius as i32 {
            core.world(core::BEGIN_SETTINGS, w)?;
            core.settings(1, task.radius as i32)?;
            core.settings(2, 0)?;
        }
        let mut decision = core.world(if task.stop { core::DISABLE } else { core::TICK }, w)?;
        if decision.command.is_none() && task.stop {
            task.stop = false;
        }
        task.decided = Some(date);
        log!("army {} day {date}: status {}", task.army.0, decision.status);
        let Some(command) = decision.command.take() else { return Ok(()) };
        let outcome = (|| -> Result<()> {
            let after = self.snapshot(game, task, command.destination)?;
            if command.kind == core::MOVE {
                let destination = command.destination.ok_or("move without destination")?;
                if !world::target_valid(&before, &after, destination, task.center) {
                    return Err("target moved, disappeared or left the range".into());
                }
            }
            // Never replace or cancel a route that this task did not give.
            let army = game.army(task.army).map_err(|e| e.to_string())?;
            if army.route_len > 0 && army.route_source != RouteSource::Own {
                return Err("the army follows a route this task did not give".into());
            }
            if command.kind == core::MOVE {
                game.army_move(task.army, command.destination.unwrap()).map_err(|e| e.to_string())
            } else {
                game.army_stop(task.army).map_err(|e| e.to_string())
            }
        })();
        let accepted = outcome.is_ok();
        task.core.as_mut().unwrap().ack(command.sequence, accepted)?;
        if accepted {
            if command.kind == core::MOVE {
                task.current_target = command.destination;
            } else {
                task.stop = false;
                task.current_target = None;
            }
        }
        log!("army {} command {} to {:?}: {}", task.army.0, if command.kind == core::MOVE { "move" } else { "stop" }, command.destination, outcome.as_ref().map_or_else(|e| e.as_str(), |_| "accepted"));
        Ok(())
    }
}

impl Extension for RegionalCombat {
    fn on_session(&mut self, game: &mut Game) {
        self.tasks.clear();
        self.topology.clear();
        self.draft = None;
        self.selected = None;
        self.painted = None;
        self.preview_retry = None;
        self.session = game.session().map(|s| s.id).unwrap_or(0);
        let tooltip = game.text("RC_TOOLTIP");
        let _ = game.set_tooltip("toggle", &tooltip);
        let saved: Saved = match game.save_data() {
            Ok(Some(s)) => s,
            Ok(None) => Saved::default(),
            Err(e) => {
                log!("stored settings unreadable, starting empty: {e}");
                Saved::default()
            }
        };
        let own: Vec<_> = game.own_armies().unwrap_or_default();
        for s in saved.armies {
            if own.iter().any(|a| a.id == s.army && a.land) {
                self.generation += 1;
                self.tasks.insert(s.army, Task::new(s.army, self.generation, s.center, s.radius.min(MAX_RADIUS), s.enabled));
            }
        }
        log!("session {}: restored {} task(s)", self.session, self.tasks.len());
    }

    fn on_frame(&mut self, game: &mut Game) {
        self.paint_ui(game);
        self.preview(game);
        self.step(game);
    }

    fn on_button(&mut self, game: &mut Game, name: &str, click: Click) {
        let Some(army) = self.selected else { return };
        match (name, click.right) {
            ("toggle", false) => self.toggle(game, army),
            ("toggle", true) => self.open_settings(game, army),
            ("settings_minus", _) | ("settings_plus", _) => {
                if let Some(d) = self.draft.as_mut() {
                    d.radius = adjust_radius(d.radius, click, name == "settings_plus");
                }
            }
            ("settings_apply", _) => self.apply_settings(game),
            ("settings_cancel", _) => self.draft = None,
            _ => {}
        }
        self.paint_ui(game);
    }

    fn on_army_ordered(&mut self, game: &mut Game, army: ArmyId) {
        if let Some(t) = self.tasks.get_mut(&army) {
            if t.enabled || t.stop {
                t.turn_off("manual order");
                self.save(game);
            }
        }
    }

    fn on_army_defeated(&mut self, game: &mut Game, army: ArmyId) {
        if let Some(t) = self.tasks.get_mut(&army) {
            if t.enabled || t.stop {
                t.turn_off("lost a battle");
                self.save(game);
            }
        }
    }

    fn on_map_lost(&mut self, _game: &mut Game) {
        self.painted = None;
    }
}

export_extension!(RegionalCombat::default());

#[cfg(test)]
mod tests {
    use super::*;
    use eu4_harmony_sdk::{testing::FakeGame, Army, CountryId, Province, Session};

    const ME: CountryId = CountryId(0x0100_0001_0053_4143);
    const ARMY: ArmyId = ArmyId(42);

    /// The mod folder, which holds `eu4-harmony/localisation/`.
    const MOD_DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");

    fn fake() -> FakeGame {
        let mut f = FakeGame::new();
        f.load_localisation(MOD_DIR, "simp_chinese").unwrap();
        f.session = Session { id: 1, date: 100, paused: false, visibility_current: true, player: ME };
        f.provinces = (0..5).map(|id| Province { id, land: id > 0, visible: true, owner: Some(ME), controller: Some(ME), ..Default::default() }).collect();
        for (a, b) in [(1, 2), (2, 3), (3, 4)] {
            f.link(a, b);
        }
        f.own_armies = vec![Army { id: ARMY, owner: ME, province: 1, land: true, regiments: 10, ..Default::default() }];
        f.selected = Some(ARMY);
        f
    }

    #[test]
    fn toggle_enables_at_the_army_location_and_saves() {
        let mut f = fake();
        let mut rc = RegionalCombat::default();
        rc.on_session(&mut f.game());
        rc.on_frame(&mut f.game());
        assert_eq!(f.element("toggle").visible, Some(true));
        assert_eq!(f.element("glow").visible, Some(false));
        rc.on_button(&mut f.game(), "toggle", Click::default());
        assert_eq!(f.element("glow").visible, Some(true));
        let saved: Saved = serde_json::from_str(&f.save_data).unwrap();
        assert_eq!(saved.armies, vec![SavedArmy { army: ARMY, enabled: true, center: 1, radius: DEFAULT_RADIUS }]);
    }

    #[test]
    fn settings_draft_applies_only_on_apply() {
        let mut f = fake();
        let mut rc = RegionalCombat::default();
        rc.on_session(&mut f.game());
        rc.on_frame(&mut f.game());
        rc.on_button(&mut f.game(), "toggle", Click { right: true, ..Default::default() });
        assert_eq!(f.element("settings_apply").visible, Some(true));
        rc.on_button(&mut f.game(), "settings_plus", Click { shift: true, ..Default::default() });
        assert_eq!(f.element("settings_radius").text.as_deref(), Some("半径 10"));
        rc.on_button(&mut f.game(), "settings_cancel", Click::default());
        assert_eq!(f.element("settings_apply").visible, Some(false));
        assert!(f.save_data.is_empty());
        rc.on_button(&mut f.game(), "toggle", Click { right: true, ..Default::default() });
        rc.on_button(&mut f.game(), "settings_minus", Click { ctrl: true, ..Default::default() });
        rc.on_button(&mut f.game(), "settings_apply", Click::default());
        let saved: Saved = serde_json::from_str(&f.save_data).unwrap();
        assert_eq!(saved.armies[0].radius, 0);
        assert!(!saved.armies[0].enabled);
    }

    #[test]
    fn manual_order_turns_the_task_off_and_restores_from_save() {
        let mut f = fake();
        let mut rc = RegionalCombat::default();
        rc.on_session(&mut f.game());
        rc.on_frame(&mut f.game());
        rc.on_button(&mut f.game(), "toggle", Click::default());
        rc.on_army_ordered(&mut f.game(), ARMY);
        let saved: Saved = serde_json::from_str(&f.save_data).unwrap();
        assert!(!saved.armies[0].enabled);
        // A new session restores what was saved, for armies that still exist.
        f.save_data = serde_json::to_string(&Saved { armies: vec![SavedArmy { army: ARMY, enabled: true, center: 2, radius: 3 }, SavedArmy { army: ArmyId(7), enabled: true, center: 2, radius: 3 }] }).unwrap();
        rc.on_session(&mut f.game());
        assert_eq!(rc.tasks.len(), 1);
        assert!(rc.tasks[&ARMY].enabled && rc.tasks[&ARMY].center == 2);
    }

    #[test]
    fn preview_paints_the_range_with_the_center_highlighted() {
        let mut f = fake();
        let mut rc = RegionalCombat::default();
        rc.on_session(&mut f.game());
        rc.on_frame(&mut f.game());
        rc.on_button(&mut f.game(), "toggle", Click { right: true, ..Default::default() });
        rc.on_button(&mut f.game(), "settings_minus", Click { ctrl: true, ..Default::default() });
        rc.on_button(&mut f.game(), "settings_plus", Click { shift: true, ..Default::default() });
        rc.on_frame(&mut f.game());
        let map = f.map.clone().unwrap();
        let ids: Vec<_> = map.iter().map(|c| c.province).collect();
        assert_eq!(ids, vec![1, 2, 3, 4]);
        assert_eq!(map[0].rgba, CENTER_COLOR);
        rc.on_button(&mut f.game(), "settings_cancel", Click::default());
        rc.on_frame(&mut f.game());
        assert!(f.map.is_none());
    }

    #[test]
    fn enabled_task_attacks_a_visible_enemy_in_range_once_per_day() {
        use eu4_harmony_sdk::testing::Command;
        let enemy_country = CountryId(0x0100_0002_0052_4146);
        let mut f = fake();
        f.set_hostile(ME, enemy_country);
        f.province_armies.insert(3, vec![Army { id: ArmyId(900), owner: enemy_country, province: 3, land: true, regiments: 5, ..Default::default() }]);
        f.routes.insert((ARMY, 3), vec![2, 3]);
        let mut rc = RegionalCombat::default();
        rc.on_session(&mut f.game());
        rc.on_frame(&mut f.game());
        rc.on_button(&mut f.game(), "toggle", Click::default());
        rc.on_frame(&mut f.game());
        assert_eq!(f.commands, vec![Command::Move(ARMY, 3)]);
        // Already decided today: no second order until the date changes.
        rc.on_frame(&mut f.game());
        assert_eq!(f.commands.len(), 1);
    }

    #[test]
    fn radius_steps_follow_modifiers() {
        assert_eq!(adjust_radius(5, Click::default(), true), 6);
        assert_eq!(adjust_radius(5, Click { shift: true, ..Default::default() }, false), 0);
        assert_eq!(adjust_radius(5, Click { ctrl: true, shift: true, ..Default::default() }, true), 15);
    }

    #[test]
    fn every_text_exists_in_both_languages() {
        let toggle = include_str!("../../eu4-harmony/ui/toggle.gui");
        let settings = include_str!("../../eu4-harmony/ui/settings.gui");
        assert!(toggle.contains("buttonText = \"RC_BUTTON\""));
        assert!(settings.contains("buttonText = \"RC_APPLY\"") && settings.contains("buttonText = \"RC_CANCEL\""));
        for (language, title) in [("simp_chinese", "§Y区域战斗§!\n"), ("english", "§YRegional Combat§!\n")] {
            let mut f = FakeGame::new();
            f.load_localisation(MOD_DIR, language).unwrap();
            for key in ["RC_BUTTON", "RC_APPLY", "RC_CANCEL", "RC_TITLE", "RC_RADIUS", "RC_TOOLTIP"] {
                assert!(f.texts.contains_key(key), "{language} has no {key}");
            }
            RegionalCombat::default().on_session(&mut f.game());
            let tooltip = f.element("toggle").tooltip.unwrap();
            assert!(tooltip.starts_with(title) && tooltip.contains("Shift") && tooltip.contains("Ctrl"), "{tooltip}");
        }
    }
}
