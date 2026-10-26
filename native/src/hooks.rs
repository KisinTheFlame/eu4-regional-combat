use crate::Result;
use std::sync::Mutex;
#[repr(C)]
pub struct HookFrame {
    pub args: [usize; 12],
    pub result: usize,
    pub return_address: usize,
    pub slot: usize,
    pub fault: usize,
}
pub type Callback = extern "C" fn(*mut HookFrame);
extern "C" {
    fn MH_Initialize() -> i32;
    fn MH_CreateHook(target: usize, detour: usize, original: *mut usize) -> i32;
    fn MH_EnableHook(target: usize) -> i32;
    fn MH_DisableHook(target: usize) -> i32;
    fn rc_observer_thunk(slot: u32, argc: u32) -> usize;
    fn rc_observer_setup(
        slot: u32,
        original: usize,
        before: Option<Callback>,
        after: Option<Callback>,
    );
}
static HOOKS: Mutex<Vec<usize>> = Mutex::new(Vec::new());
pub fn observe(
    target: usize,
    argc: u32,
    before: Option<Callback>,
    after: Option<Callback>,
) -> Result<usize> {
    let mut hooks = HOOKS.lock().map_err(|_| "Hook lock poisoned")?;
    if hooks.contains(&target) {
        return Err(format!("Duplicate hook {target:x}"));
    }
    if hooks.is_empty() {
        let code = unsafe { MH_Initialize() };
        if code != 0 && code != 1 {
            return Err(format!("MinHook initialize {code}"));
        }
    }
    let slot = hooks.len();
    if slot >= 48 || argc > 12 {
        return Err("Hook bound".into());
    }
    let thunk = unsafe { rc_observer_thunk(slot as u32, argc) };
    if thunk == 0 {
        return Err("Missing scalar thunk".into());
    }
    let mut original = 0;
    let code = unsafe { MH_CreateHook(target, thunk, &mut original) };
    if code != 0 {
        return Err(format!("Create hook {target:x}: {code}"));
    }
    unsafe { rc_observer_setup(slot as u32, original, before, after) };
    hooks.push(target);
    Ok(original)
}
pub fn enable_all() -> Result<()> {
    let result = unsafe { MH_EnableHook(0) };
    if result == 0 {
        Ok(())
    } else {
        Err(format!("Enable hooks {result}"))
    }
}
pub fn disable_all() -> Result<()> {
    let result = unsafe { MH_DisableHook(0) };
    if result == 0 {
        Ok(())
    } else {
        Err(format!("Disable hooks {result}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    static OBSERVED: AtomicUsize = AtomicUsize::new(0);
    extern "C" fn after(f: *mut HookFrame) {
        let f = unsafe { &*f };
        if f.fault == 1 && f.result == usize::MAX {
            OBSERVED.fetch_add(1, Ordering::SeqCst);
        }
    }
    #[test]
    fn observer_finally_releases_state_on_native_exception() {
        extern "C" {
            fn rc_test_access_violation() -> usize;
        }
        // No inline patch in tests: exercise the actual C++ thunk and its original
        // target directly, with the SEH exception caught outside that native stack.
        unsafe {
            rc_observer_setup(
                47,
                rc_test_access_violation as *const () as usize,
                None,
                Some(after),
            );
        }
        let thunk = unsafe { rc_observer_thunk(47, 0) };
        let error = crate::memory::Memory { base: 0 }
            .call(thunk, &[])
            .unwrap_err();
        assert!(error.contains("c0000005"));
        assert_eq!(OBSERVED.load(Ordering::SeqCst), 1);
    }
}
