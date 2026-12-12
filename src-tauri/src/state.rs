use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use crate::services::store::Store;

/// Tracks the in-flight weather refresh so it can be de-duplicated and aborted
/// when location/cache/preferences change. A generation counter lets a late
/// result detect that it has been superseded and discard itself instead of
/// overwriting a newer manual location or a freshly cleared cache.
pub struct WeatherTaskSlot {
    generation: Arc<AtomicU64>,
    cancel: Arc<tokio::sync::Notify>,
    // Lock order: commit -> flights/store. Never held across an await.
    pub commit: Mutex<()>,
    // Provider throttling must survive a failed persistence attempt in this process.
    pub retry: Mutex<HashMap<&'static str, (u32, i64)>>,
    pub flights: Mutex<
        HashMap<
            String,
            tokio::sync::watch::Receiver<
                Option<Result<crate::services::weather::FlightValue, String>>,
            >,
        >,
    >,
}

impl WeatherTaskSlot {
    fn new() -> Self {
        WeatherTaskSlot {
            generation: Arc::new(AtomicU64::new(0)),
            cancel: Arc::new(tokio::sync::Notify::new()),
            commit: Mutex::new(()),
            retry: Mutex::new(HashMap::new()),
            flights: Mutex::new(HashMap::new()),
        }
    }

    /// Current generation. Captured before a fetch; compared after to detect
    /// that the location/cache/preferences invalidated the in-flight work.
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::Relaxed)
    }

    pub fn cancel_notify(&self) -> Arc<tokio::sync::Notify> {
        self.cancel.clone()
    }

    /// Caller holds commit, including persistence and event publication.
    pub fn invalidate_locked(&self) {
        self.generation.fetch_add(1, Ordering::Relaxed);
        self.cancel.notify_waiters();
    }

    /// True when no task is currently registered (test/diagnostics helper).
    #[allow(dead_code)]
    pub fn is_idle(&self) -> bool {
        self.flights
            .lock()
            .expect("weather task mutex poisoned")
            .is_empty()
    }
}

pub struct AppState {
    pub store: Arc<Store>,
    pub http: reqwest::Client,
    // Runtime network governance flags, mirrored from StoreData so background
    // tasks and commands can read them without locking the store mutex. Held
    // behind an Arc so spawned background tasks observe live updates.
    weather_enabled: Arc<AtomicBool>,
    network_enabled: Arc<AtomicBool>,
    // Serializes preference commits and flag publication. Never held across a
    // GUI dispatch or await; failed writes leave the old flags retryable.
    runtime_preferences: Mutex<()>,
    pub weather_task: Arc<WeatherTaskSlot>,
    pub markets: crate::services::markets::MarketRuntime,
    pub countdown_schedule: crate::services::countdown::ScheduleSignal,
    // Last global-shortcut registration error (None when registered cleanly).
    // Surfaced to the UI so a conflict is visible without disabling the app.
    pub global_shortcut_error: Mutex<Option<String>>,
    pub wake_shortcut: crate::wake_shortcut::Runtime,
}

impl AppState {
    pub fn new(dir: std::path::PathBuf) -> Self {
        let store = Store::open(dir);
        let (weather_enabled, network_enabled) = {
            let data = store.data.lock().expect("store mutex poisoned");
            (data.weather_enabled, data.network_enabled)
        };
        if let Err(error) = store.persist() {
            eprintln!("Failed to persist startup store: {error}");
        }
        let store = Arc::new(store);

        let http = reqwest::Client::builder()
            .user_agent("calendar-desktop/0.1")
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .expect("failed to build http client");

        AppState {
            store,
            http,
            weather_enabled: Arc::new(AtomicBool::new(weather_enabled)),
            network_enabled: Arc::new(AtomicBool::new(network_enabled)),
            runtime_preferences: Mutex::new(()),
            weather_task: Arc::new(WeatherTaskSlot::new()),
            markets: crate::services::markets::MarketRuntime::default(),
            countdown_schedule: crate::services::countdown::ScheduleSignal::default(),
            global_shortcut_error: Mutex::new(None),
            wake_shortcut: crate::wake_shortcut::Runtime::default(),
        }
    }

    pub fn weather_enabled(&self) -> bool {
        self.weather_enabled.load(Ordering::Relaxed)
    }

    pub fn network_enabled(&self) -> bool {
        self.network_enabled.load(Ordering::Relaxed)
    }

    /// Clones suitable for capturing inside spawned background tasks so they can
    /// re-check the live flag immediately before issuing a network request.
    pub fn weather_flag(&self) -> Arc<AtomicBool> {
        self.weather_enabled.clone()
    }

    pub fn network_flag(&self) -> Arc<AtomicBool> {
        self.network_enabled.clone()
    }

    /// Read a coherent preference pair without observing partial publication.
    pub fn runtime_preferences(&self) -> crate::domain::RuntimePreferences {
        let _guard = self
            .runtime_preferences
            .lock()
            .expect("runtime preferences mutex poisoned");
        crate::domain::RuntimePreferences {
            weather_enabled: self.weather_enabled(),
            network_enabled: self.network_enabled(),
        }
    }

    /// Serialize persistence and publication, skipping unchanged preferences.
    /// A failed write leaves flags and cancellation state unchanged for retry.
    pub fn set_runtime_preferences(
        &self,
        weather_enabled: bool,
        network_enabled: bool,
    ) -> Result<bool, String> {
        let _guard = self
            .runtime_preferences
            .lock()
            .map_err(|error| error.to_string())?;
        let current_weather = self.weather_enabled();
        let current_network = self.network_enabled();
        if current_weather == weather_enabled && current_network == network_enabled {
            return Ok(false);
        }
        let _commit = self
            .weather_task
            .commit
            .lock()
            .map_err(|error| error.to_string())?;
        let mut markets = self.markets.cache.lock().map_err(|error| error.to_string())?;
        self.store.transaction(|data| {
            data.weather_enabled = weather_enabled;
            data.network_enabled = network_enabled;
            Ok(())
        })?;
        self.weather_enabled
            .store(weather_enabled, Ordering::Relaxed);
        self.network_enabled
            .store(network_enabled, Ordering::Relaxed);
        if !weather_enabled || !network_enabled {
            self.weather_task.invalidate_locked();
        }
        if !network_enabled {
            markets.invalidate();
            self.markets.cancel.notify_waiters();
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_state() -> AppState {
        let dir = std::env::temp_dir().join(format!(
            "calendar-state-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        AppState::new(dir)
    }

    #[test]
    fn defaults_are_enabled() {
        let state = tmp_state();
        assert!(state.weather_enabled(), "weather_enabled defaults to true");
        assert!(state.network_enabled(), "network_enabled defaults to true");
        assert!(state.weather_task.is_idle());
    }

    #[test]
    fn toggling_flags_persists_and_aborts_on_disable() {
        let state = tmp_state();

        // Disabling must persist and cancel any in-flight work.
        let changed = state.set_runtime_preferences(false, false).unwrap();
        assert!(changed, "disabling should report a change");
        assert!(!state.weather_enabled());
        assert!(!state.network_enabled());
        {
            let data = state.store.data.lock().unwrap();
            assert!(!data.weather_enabled);
            assert!(!data.network_enabled);
        }

        // Re-enabling also persists.
        let changed = state.set_runtime_preferences(true, true).unwrap();
        assert!(changed);
        assert!(state.weather_enabled());
        assert!(state.network_enabled());

        // Repeatedly setting the same values must NOT report a change (no write).
        let changed = state.set_runtime_preferences(true, true).unwrap();
        assert!(!changed, "unchanged values should not trigger a write");
    }

    #[test]
    fn failed_preference_save_preserves_flags_and_retries() {
        let state = tmp_state();
        let dir = state.store.dir.clone();
        // A directory at the staging path reliably fails on Windows and Unix.
        let tmp = dir.join("calendar-data.json.tmp");
        std::fs::create_dir(&tmp).unwrap();
        let generation = state.weather_task.generation();
        assert!(state.set_runtime_preferences(false, false).is_err());
        assert!(state.weather_enabled());
        assert!(state.network_enabled());
        assert_eq!(state.weather_task.generation(), generation);
        assert!(!state.store.health().last_write_ok);
        let saved = Store::open(dir.clone());
        assert!(saved.data.lock().unwrap().network_enabled);
        drop(saved);
        std::fs::remove_dir(&tmp).unwrap();
        assert!(state.set_runtime_preferences(false, false).unwrap());
        assert!(state.store.health().last_write_ok);
        let reopened = AppState::new(dir.clone());
        assert!(!reopened.weather_enabled());
        assert!(!reopened.network_enabled());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn unchanged_preferences_do_not_attempt_a_write() {
        let state = tmp_state();
        let dir = state.store.dir.clone();
        std::fs::create_dir(dir.join("calendar-data.json.tmp")).unwrap();
        assert!(!state.set_runtime_preferences(true, true).unwrap());
        assert!(state.store.health().last_write_ok);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn concurrent_preferences_keep_flags_memory_and_disk_in_order() {
        let state = Arc::new(tmp_state());
        let dir = state.store.dir.clone();
        let barrier = Arc::new(std::sync::Barrier::new(5));
        std::thread::scope(|scope| {
            for worker in 0..4 {
                let state = state.clone();
                let barrier = barrier.clone();
                scope.spawn(move || {
                    barrier.wait();
                    for turn in 0..12 {
                        let enabled = (worker + turn) % 2 == 0;
                        state.set_runtime_preferences(enabled, enabled).unwrap();
                        let _guard = state.runtime_preferences.lock().unwrap();
                        let data = state.store.data.lock().unwrap();
                        assert_eq!(state.weather_enabled(), data.weather_enabled);
                        assert_eq!(state.network_enabled(), data.network_enabled);
                        let disk: crate::domain::StoreData = serde_json::from_str(
                            &std::fs::read_to_string(state.store.dir.join("calendar-data.json"))
                                .unwrap(),
                        )
                        .unwrap();
                        assert_eq!(disk.weather_enabled, data.weather_enabled);
                        assert_eq!(disk.network_enabled, data.network_enabled);
                    }
                });
            }
            barrier.wait();
        });
        std::fs::remove_dir_all(dir).unwrap();
    }
}
