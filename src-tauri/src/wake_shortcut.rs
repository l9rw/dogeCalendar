use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};

#[derive(Default)]
pub struct Runtime {
    busy: AtomicBool,
    active: AtomicU32,
    recording: AtomicBool,
}

pub struct EntryChange<'a>(&'a AtomicBool);

impl Drop for EntryChange<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

impl Runtime {
    // Never wait on the GUI thread: plugin registration needs that thread.
    pub fn begin(&self) -> Result<EntryChange<'_>, String> {
        self.busy.compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .map(|_| EntryChange(&self.busy))
            .map_err(|_| "busy".into())
    }

    pub fn active(&self) -> u32 {
        self.active.load(Ordering::Acquire)
    }

    pub fn publish(&self, id: u32) {
        self.active.store(id, Ordering::Release);
    }

    pub fn set_recording(&self, enabled: bool) {
        self.recording.store(enabled, Ordering::Release);
    }

    pub fn recording(&self) -> bool {
        self.recording.load(Ordering::Acquire)
    }
}

pub fn validate(value: &str) -> Result<Shortcut, String> {
    let shortcut: Shortcut = value.parse().map_err(|_| "invalid".to_string())?;
    let mods = shortcut.mods;
    let key = shortcut.key.to_string();
    let function = key.strip_prefix('F').and_then(|s| s.parse::<u8>().ok())
        .is_some_and(|n| (1..=24).contains(&n));
    let letter_or_digit = (key.starts_with("Key") && key.len() == 4)
        || (key.starts_with("Digit") && key.len() == 6);
    let strong = mods.intersects(Modifiers::CONTROL | Modifiers::SUPER);
    let count = mods.bits().count_ones();
    if (!function && !letter_or_digit) || mods.is_empty()
        || (!function && (!strong || count < 2))
        || (shortcut.key == Code::F4 && mods.contains(Modifiers::ALT))
        || (shortcut.key == Code::KeyQ && mods.contains(Modifiers::SUPER))
    {
        return Err("invalid".into());
    }
    Ok(shortcut)
}

pub trait Registration {
    fn register(&self, shortcut: Shortcut) -> Result<(), String>;
    fn unregister(&self, shortcut: Shortcut) -> Result<(), String>;
}

// Keep the previous registration until both candidate registration and saving
// succeed. Disabled edits still register/unregister a real OS probe; next=None
// only toggles the existing binding, even if startup could not register it.
pub fn change(
    os: &impl Registration,
    runtime: &Runtime,
    previous: Option<Shortcut>,
    next: Option<Shortcut>,
    enabled: bool,
    persist: impl FnOnce() -> Result<(), String>,
) -> Result<Option<String>, String> {
    let target = next.or(previous);
    if enabled && target.is_none() {
        return Err("invalid".into());
    }
    let candidate = next.filter(|key| Some(*key) != previous);
    if let Some(key) = candidate {
        os.register(key).map_err(|e| format!("conflict:{e}"))?;
    }
    if !enabled {
        if let Some(key) = candidate {
            os.unregister(key).map_err(|e| format!("registration:{e}"))?;
        }
        if let Some(old) = previous {
            os.unregister(old).map_err(|e| format!("registration:{e}"))?;
            runtime.publish(0);
        }
    }
    if let Err(error) = persist() {
        let rollback = if !enabled {
            previous.map(|old| os.register(old).map(|_| runtime.publish(old.id()))).transpose()
        } else if let Some(key) = candidate {
            os.unregister(key).map(|_| None)
        } else {
            Ok(None)
        };
        return Err(match rollback {
            Ok(_) => format!("save:{error}"),
            Err(rollback) => format!("rollback:{error}; {rollback}"),
        });
    }
    if enabled {
        let next = target.expect("enabled target validated above");
        runtime.publish(next.id());
        if let Some(old) = previous.filter(|key| *key != next) {
            // The new key is already working. An OS cleanup error must not
            // misreport it as unavailable or roll back the working entry.
            if let Err(error) = os.unregister(old) {
                return Ok(Some(format!("cleanup:{error}")));
            }
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[derive(Default)]
    struct Mock {
        keys: RefCell<Vec<Shortcut>>,
        conflict: RefCell<Option<Shortcut>>,
        unregister_failure: RefCell<Option<Shortcut>>,
    }
    impl Registration for Mock {
        fn register(&self, key: Shortcut) -> Result<(), String> {
            if *self.conflict.borrow() == Some(key) { return Err("occupied".into()); }
            self.keys.borrow_mut().push(key);
            Ok(())
        }
        fn unregister(&self, key: Shortcut) -> Result<(), String> {
            if *self.unregister_failure.borrow() == Some(key) { return Err("OS failure".into()); }
            self.keys.borrow_mut().retain(|k| *k != key);
            Ok(())
        }
    }

    #[test]
    fn validates_safe_combinations() {
        for key in ["CmdOrCtrl+Shift+D", "Ctrl+Shift+KeyK", "Ctrl+Alt+E", "Ctrl+Alt+Digit2", "Alt+F8", "Super+Shift+Digit2"] {
            assert!(validate(key).is_ok(), "{key}");
        }
        for key in ["D", "Shift+D", "Ctrl+C", "Alt+F4", "AltGraph+E", "Super+Shift+Q", "Ctrl+Shift+Escape", "Ctrl+Shift+D+K"] {
            assert!(validate(key).is_err(), "{key}");
        }
    }

    #[test]
    fn conflict_keeps_old_key_even_for_disabled_capture() {
        let os = Mock::default();
        let runtime = Runtime::default();
        let old = validate("Ctrl+Shift+D").unwrap();
        let new = validate("Ctrl+Shift+K").unwrap();
        os.register(old).unwrap();
        runtime.publish(old.id());
        *os.conflict.borrow_mut() = Some(new);
        for enabled in [true, false] {
            assert!(change(&os, &runtime, Some(old), Some(new), enabled, || panic!("must not save")).unwrap_err().starts_with("conflict:"));
            assert_eq!(*os.keys.borrow(), vec![old]);
            assert_eq!(runtime.active(), old.id());
        }
    }

    #[test]
    fn persistence_failure_restores_os_and_active_key() {
        for enabled in [true, false] {
            let os = Mock::default();
            let runtime = Runtime::default();
            let old = validate("Ctrl+Shift+D").unwrap();
            let new = validate("Ctrl+Shift+K").unwrap();
            os.register(old).unwrap();
            runtime.publish(old.id());
            assert!(change(&os, &runtime, Some(old), Some(new), enabled, || Err("disk".into())).unwrap_err().starts_with("save:"));
            assert_eq!(*os.keys.borrow(), vec![old]);
            assert_eq!(runtime.active(), old.id());
        }
    }

    #[test]
    fn disabled_probe_does_not_remain_registered_and_switch_is_make_before_break() {
        let os = Mock::default();
        let runtime = Runtime::default();
        let old = validate("Ctrl+Shift+D").unwrap();
        let new = validate("Ctrl+Shift+K").unwrap();
        change(&os, &runtime, None, Some(new), false, || { assert!(os.keys.borrow().is_empty()); Ok(()) }).unwrap();
        os.register(old).unwrap();
        runtime.publish(old.id());
        change(&os, &runtime, Some(old), Some(new), true, || {
            assert_eq!(*os.keys.borrow(), vec![old, new]);
            assert_eq!(runtime.active(), old.id());
            Ok(())
        }).unwrap();
        assert_eq!(*os.keys.borrow(), vec![new]);
        assert_eq!(runtime.active(), new.id());
    }

    #[test]
    fn entry_guard_is_nonblocking() {
        let runtime = Runtime::default();
        let first = runtime.begin().unwrap();
        assert!(runtime.begin().is_err());
        drop(first);
        assert!(runtime.begin().is_ok());
    }

    #[test]
    fn disable_unregister_failure_preserves_live_entry_and_skips_save() {
        let os = Mock::default();
        let runtime = Runtime::default();
        let old = validate("Ctrl+Shift+D").unwrap();
        os.register(old).unwrap();
        runtime.publish(old.id());
        *os.unregister_failure.borrow_mut() = Some(old);
        assert!(change(&os, &runtime, Some(old), None, false, || panic!("must not save")).unwrap_err().starts_with("registration:"));
        assert_eq!(*os.keys.borrow(), vec![old]);
        assert_eq!(runtime.active(), old.id());
    }

    #[test]
    fn failed_rollback_is_explicit_and_does_not_advertise_missing_entry() {
        let os = Mock::default();
        let runtime = Runtime::default();
        let old = validate("Ctrl+Shift+D").unwrap();
        os.register(old).unwrap();
        runtime.publish(old.id());
        assert!(change(&os, &runtime, Some(old), None, false, || {
            *os.conflict.borrow_mut() = Some(old);
            Err("disk".into())
        }).unwrap_err().starts_with("rollback:"));
        assert!(os.keys.borrow().is_empty());
        assert_eq!(runtime.active(), 0);
    }

    #[test]
    fn retired_key_cleanup_failure_keeps_new_key_effective() {
        let os = Mock::default();
        let runtime = Runtime::default();
        let old = validate("Ctrl+Shift+D").unwrap();
        let new = validate("Ctrl+Shift+K").unwrap();
        os.register(old).unwrap();
        runtime.publish(old.id());
        *os.unregister_failure.borrow_mut() = Some(old);
        assert!(change(&os, &runtime, Some(old), Some(new), true, || Ok(())).unwrap().unwrap().starts_with("cleanup:"));
        assert_eq!(runtime.active(), new.id());
    }

    #[test]
    fn failed_enable_from_disabled_removes_candidate() {
        let os = Mock::default();
        let runtime = Runtime::default();
        let new = validate("Ctrl+Shift+K").unwrap();
        assert!(change(&os, &runtime, None, Some(new), true, || Err("disk".into())).unwrap_err().starts_with("save:"));
        assert!(os.keys.borrow().is_empty());
        assert_eq!(runtime.active(), 0);
    }

    #[test]
    fn recording_does_not_change_entry_availability() {
        let runtime = Runtime::default();
        runtime.publish(42);
        runtime.set_recording(true);
        assert!(runtime.recording());
        assert_eq!(runtime.active(), 42);
        runtime.set_recording(false);
        assert!(!runtime.recording());
        assert_eq!(runtime.active(), 42);
    }

    #[test]
    fn unavailable_startup_binding_can_be_disabled_but_explicit_disabled_edit_probes() {
        let os = Mock::default();
        let runtime = Runtime::default();
        let stored = validate("Ctrl+Alt+K").unwrap();
        *os.conflict.borrow_mut() = Some(stored);
        let mut persisted = false;
        change(&os, &runtime, None, None, false, || { persisted = true; Ok(()) }).unwrap();
        assert!(persisted, "OFF must save without probing the unavailable stored key");
        assert_eq!(runtime.active(), 0);
        assert!(os.keys.borrow().is_empty());
        assert!(change(&os, &runtime, None, Some(stored), false, || panic!("conflict must not save")).unwrap_err().starts_with("conflict:"));
        assert_eq!(runtime.active(), 0);
        assert!(os.keys.borrow().is_empty());
    }

    #[test]
    fn disable_without_binding_restores_live_key_on_save_failure() {
        let os = Mock::default();
        let runtime = Runtime::default();
        let old = validate("Ctrl+Alt+K").unwrap();
        os.register(old).unwrap();
        runtime.publish(old.id());
        assert!(change(&os, &runtime, Some(old), None, false, || Err("disk".into())).unwrap_err().starts_with("save:"));
        assert_eq!(*os.keys.borrow(), vec![old]);
        assert_eq!(runtime.active(), old.id());
    }
}
