use std::collections::HashSet;

use chrono_tz::Tz;
use tauri::State;

use crate::domain::{WorldClockConfig, WorldClockSnapshot};
use crate::services::store::Store;
use crate::services::world_time;
use crate::state::AppState;

#[tauri::command]
pub fn world_time_list_cities() -> Vec<crate::domain::City> {
    world_time::list_cities()
}

#[tauri::command]
pub fn world_time_search(query: String) -> Vec<crate::domain::City> {
    world_time::search_cities(&query)
}

#[tauri::command]
pub fn world_time_clocks(
    state: State<'_, AppState>,
    local_timezone: Option<String>,
) -> Vec<WorldClockSnapshot> {
    let configs: Vec<WorldClockConfig> = {
        let data = state.store.data.lock().expect("store mutex poisoned");
        data.world_clocks.clone()
    };
    world_time::snapshots_with_local(&configs, local_timezone.as_deref())
}

#[tauri::command]
pub fn world_time_use_24_hour(state: State<'_, AppState>) -> bool {
    state
        .store
        .data
        .lock()
        .expect("store mutex poisoned")
        .use_24_hour
}

#[tauri::command]
pub fn world_time_set_use_24_hour(state: State<'_, AppState>, enabled: bool) -> Result<(), String> {
    state.store.transaction(|data| {
        data.use_24_hour = enabled;
        Ok(())
    })
}

#[tauri::command]
pub fn world_time_add(
    state: State<'_, AppState>,
    label: String,
    timezone: String,
) -> Result<(), String> {
    add_clock(&state.store, label, timezone)
}

fn add_clock(store: &Store, label: String, timezone: String) -> Result<(), String> {
    timezone
        .parse::<Tz>()
        .map_err(|_| format!("Invalid IANA timezone: {timezone}"))?;
    store.transaction(|data| {
        if data.world_clocks.iter().any(|c| c.timezone == timezone) {
            return Ok(());
        }
        data.world_clocks.push(WorldClockConfig { label, timezone });
        Ok(())
    })
}

#[tauri::command]
pub fn world_time_remove(state: State<'_, AppState>, timezone: String) -> Result<(), String> {
    remove_clock(&state.store, timezone)
}

fn remove_clock(store: &Store, timezone: String) -> Result<(), String> {
    store.transaction(|data| {
        data.world_clocks.retain(|c| c.timezone != timezone);
        Ok(())
    })
}

#[tauri::command]
pub fn world_time_reorder(
    state: State<'_, AppState>,
    timezones: Vec<String>,
) -> Result<(), String> {
    reorder_clocks(&state.store, timezones)
}

fn reorder_clocks(store: &Store, timezones: Vec<String>) -> Result<(), String> {
    store.transaction(|data| {
        // A partial order is allowed; omitted clocks retain their relative order.
        // Reject invalid input instead of duplicating or silently dropping clocks.
        let mut seen = HashSet::new();
        let mut reordered = Vec::new();
        for tz in &timezones {
            if !seen.insert(tz) {
                return Err(format!("Duplicate timezone in reorder: {tz}"));
            }
            let config = data
                .world_clocks
                .iter()
                .find(|c| &c.timezone == tz)
                .ok_or_else(|| format!("Unknown timezone in reorder: {tz}"))?;
            reordered.push(config.clone());
        }
        for config in data.world_clocks.clone() {
            if !timezones.contains(&config.timezone) {
                reordered.push(config);
            }
        }
        data.world_clocks = reordered;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> AppState {
        AppState::new(std::env::temp_dir().join(format!(
            "calendar-world-clock-test-{}",
            uuid::Uuid::new_v4()
        )))
    }

    fn zones(store: &Store) -> Vec<String> {
        store
            .data
            .lock()
            .unwrap()
            .world_clocks
            .iter()
            .map(|clock| clock.timezone.clone())
            .collect()
    }

    #[test]
    fn crud_preserves_order_and_empty_list_across_app_restart() {
        let state = state();
        let store = &state.store;
        let initial = zones(store);
        assert!(!initial.is_empty());
        for timezone in initial {
            remove_clock(store, timezone).unwrap();
        }
        assert!(zones(store).is_empty());
        assert!(
            world_time::snapshots_with_local(&store.data.lock().unwrap().world_clocks, None)
                .is_empty()
        );
        let dir = store.dir.clone();
        drop(state);
        let reopened = AppState::new(dir.clone());
        let store = &reopened.store;
        assert!(zones(store).is_empty());
        add_clock(store, "Tokyo".into(), "Asia/Tokyo".into()).unwrap();
        add_clock(store, "Duplicate".into(), "Asia/Tokyo".into()).unwrap();
        add_clock(store, "London".into(), "Europe/London".into()).unwrap();
        assert!(add_clock(store, "Invalid".into(), "Not/A_Timezone".into()).is_err());
        assert_eq!(zones(store), ["Asia/Tokyo", "Europe/London"]);
        reorder_clocks(store, vec!["Europe/London".into()]).unwrap();
        assert_eq!(zones(store), ["Europe/London", "Asia/Tokyo"]);
        assert!(reorder_clocks(store, vec!["Asia/Tokyo".into(), "Asia/Tokyo".into()]).is_err());
        assert!(reorder_clocks(store, vec!["America/New_York".into()]).is_err());
        assert_eq!(zones(store), ["Europe/London", "Asia/Tokyo"]);
        let saved = Store::open(dir.clone());
        assert_eq!(zones(&saved), zones(store));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn all_clock_mutations_report_write_errors_and_preserve_state() {
        let state = state();
        let store = &state.store;
        let initial = zones(store);
        std::fs::create_dir(store.dir.join("calendar-data.json.tmp")).unwrap();
        assert!(add_clock(store, "Honolulu".into(), "Pacific/Honolulu".into()).is_err());
        assert!(remove_clock(store, initial[0].clone()).is_err());
        assert!(reorder_clocks(store, initial.iter().rev().cloned().collect()).is_err());
        assert_eq!(zones(store), initial);
        assert!(!store.health().last_write_ok);
        std::fs::remove_dir_all(&store.dir).unwrap();
    }
}
