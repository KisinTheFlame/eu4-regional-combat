pub type Result<T> = std::result::Result<T, String>;
pub mod bootstrap;
pub mod core;
pub mod hooks;
pub mod localization;
pub mod memory;
pub mod orders;
pub mod runtime;
pub mod saves;
pub mod ui;
pub mod world;
// Modules are integrated after independent ports compile against the same ABI.
use std::sync::Mutex;
static EVENTS: Mutex<Vec<serde_json::Value>> = Mutex::new(Vec::new());
pub fn emit(value: serde_json::Value) {
    if let Ok(mut events) = EVENTS.lock() {
        if events.len() < 10000 {
            events.push(value);
        }
    }
}
pub fn guard(f: impl FnOnce() -> Result<()>) {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(Ok(())) => {}
        Ok(Err(error)) => emit(serde_json::json!({"event":"native-error","error":error})),
        Err(_) => emit(serde_json::json!({"event":"native-panic"})),
    }
}
