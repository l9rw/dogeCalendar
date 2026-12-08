use crate::domain::{CachedWeather, StoredLocation};
use crate::domain::{StoreData, WeatherInvalidation, WeatherReport};
use crate::providers::{open_meteo, reverse_geocode};
use crate::services::store::Store;
use crate::state::{AppState, WeatherTaskSlot};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::{future::Future, pin::Pin};
use tauri::Emitter;

type Fetch<T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send>>;
type WeatherFetch = Arc<dyn Fn(StoredLocation, String) -> Fetch<CachedWeather> + Send + Sync>;
type LocationFetch = Arc<dyn Fn() -> Fetch<StoredLocation> + Send + Sync>;

#[derive(Clone)]
pub enum FlightValue {
    Location(Option<StoredLocation>),
    Weather(WeatherReport),
}

#[derive(Clone)]
pub enum WeatherEvent {
    Invalidated(WeatherInvalidation),
    Refreshed(WeatherReport),
}

#[derive(Clone)]
pub struct WeatherRuntime {
    store: Arc<Store>,
    slot: Arc<WeatherTaskSlot>,
    weather_enabled: Arc<AtomicBool>,
    network_enabled: Arc<AtomicBool>,
    fetch_weather: WeatherFetch,
    fetch_location: LocationFetch,
    emit: Arc<dyn Fn(WeatherEvent) + Send + Sync>,
}

impl WeatherRuntime {
    pub fn new(state: &AppState, app: tauri::AppHandle) -> Self {
        let weather_http = state.http.clone();
        let location_http = state.http.clone();
        Self {
            store: state.store.clone(),
            slot: state.weather_task.clone(),
            weather_enabled: state.weather_flag(),
            network_enabled: state.network_flag(),
            fetch_weather: Arc::new(move |location, language| {
                let http = weather_http.clone();
                Box::pin(async move { fetch_fresh(&http, &location, &language).await })
            }),
            fetch_location: Arc::new(move || {
                let http = location_http.clone();
                Box::pin(
                    async move { crate::services::location::resolve_location(&http, None).await },
                )
            }),
            emit: Arc::new(move |event| match event {
                WeatherEvent::Invalidated(value) => {
                    let _ = app.emit("weather-invalidated", value);
                }
                WeatherEvent::Refreshed(value) => {
                    let _ = app.emit("weather-refreshed", value);
                }
            }),
        }
    }

    fn enabled(&self) -> bool {
        self.weather_enabled.load(Ordering::Relaxed) && self.network_enabled.load(Ordering::Relaxed)
    }

    pub fn mutate(
        &self,
        change: impl FnOnce(&mut StoreData) -> Result<(), String>,
    ) -> Result<(), String> {
        let _commit = self.slot.commit.lock().map_err(|e| e.to_string())?;
        self.store.transaction(change)?;
        self.slot.invalidate_locked();
        let location = self
            .store
            .data
            .lock()
            .map_err(|e| e.to_string())?
            .location
            .clone();
        (self.emit)(WeatherEvent::Invalidated(WeatherInvalidation {
            generation: self.slot.generation(),
            location,
        }));
        Ok(())
    }

    fn memory_backoff(&self, kind: &'static str, now: i64) -> bool {
        self.slot
            .retry
            .lock()
            .expect("weather retry mutex poisoned")
            .get(kind)
            .is_some_and(|(failures, at)| in_backoff(*failures, Some(*at), now))
    }

    fn remember_failure(&self, kind: &'static str, now: i64) {
        let mut retry = self
            .slot
            .retry
            .lock()
            .expect("weather retry mutex poisoned");
        let entry = retry.entry(kind).or_insert((0, 0));
        entry.0 = entry.0.saturating_add(1);
        entry.1 = now;
    }

    fn check(&self, generation: u64) -> Result<(), String> {
        if self.slot.generation() != generation || !self.enabled() {
            return Err("Weather refresh cancelled".into());
        }
        Ok(())
    }

    pub fn clear_cache(&self) -> Result<(), String> {
        self.mutate(|data| {
            data.weather = None;
            data.weather_language.clear();
            // Clearing visible data must not bypass provider failure backoff.
            Ok(())
        })
    }

    // Both cold callers and background refreshes subscribe to the same retained
    // result. watch avoids notify registration/completion lost-wakeup races.
    fn flight(
        &self,
        key: String,
        generation: u64,
        target: Option<(StoredLocation, String)>,
    ) -> tokio::sync::watch::Receiver<Option<Result<FlightValue, String>>> {
        let mut flights = self
            .slot
            .flights
            .lock()
            .expect("weather flights mutex poisoned");
        if let Some(receiver) = flights.get(&key) {
            return receiver.clone();
        }
        let (sender, receiver) = tokio::sync::watch::channel(None);
        flights.insert(key.clone(), receiver.clone());
        let runtime = self.clone();
        tauri::async_runtime::spawn(async move {
            let cancel = runtime.slot.cancel_notify();
            let notified = cancel.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let result = if let Err(error) = runtime.check(generation) {
                Err(error)
            } else {
                tokio::select! {
                    biased;
                    _ = &mut notified => Err("Weather refresh cancelled".into()),
                    result = runtime.run(generation, target) => result,
                }
            };
            let _commit = runtime
                .slot
                .commit
                .lock()
                .expect("weather commit mutex poisoned");
            sender.send_replace(Some(result));
            runtime
                .slot
                .flights
                .lock()
                .expect("weather flights mutex poisoned")
                .remove(&key);
        });
        receiver
    }

    async fn wait(
        mut receiver: tokio::sync::watch::Receiver<Option<Result<FlightValue, String>>>,
    ) -> Result<FlightValue, String> {
        loop {
            if let Some(result) = receiver.borrow_and_update().clone() {
                return result;
            }
            receiver
                .changed()
                .await
                .map_err(|_| "Weather refresh cancelled".to_string())?;
        }
    }

    async fn run(
        &self,
        generation: u64,
        target: Option<(StoredLocation, String)>,
    ) -> Result<FlightValue, String> {
        self.check(generation)?;
        if let Some((location, language)) = target {
            let result = (self.fetch_weather)(location.clone(), language.clone()).await;
            let now = chrono::Utc::now().timestamp();
            let _commit = self.slot.commit.lock().map_err(|e| e.to_string())?;
            self.check(generation)?;
            match result {
                Ok(weather) => {
                    self.store.transaction(|data| {
                        data.weather = Some(weather.clone());
                        data.weather_language = language.clone();
                        data.weather_failures = 0;
                        data.last_weather_attempt = Some(now);
                        Ok(())
                    })?;
                    self.slot
                        .retry
                        .lock()
                        .expect("weather retry mutex poisoned")
                        .remove("weather");
                    let report = WeatherReport {
                        data: weather,
                        from_cache: false,
                        stale: false,
                        generation,
                        language,
                        location: Some(location),
                    };
                    (self.emit)(WeatherEvent::Refreshed(report.clone()));
                    Ok(FlightValue::Weather(report))
                }
                Err(error) => {
                    self.remember_failure("weather", now);
                    record_failure(&self.store, now)?;
                    Err(error)
                }
            }
        } else {
            let result = (self.fetch_location)().await;
            let now = chrono::Utc::now().timestamp();
            let _commit = self.slot.commit.lock().map_err(|e| e.to_string())?;
            self.check(generation)?;
            match result {
                Ok(mut location) => {
                    location.fetched_at = Some(now);
                    let changed = self.store.transaction(|data| {
                        let changed = data
                            .location
                            .as_ref()
                            .map(|old| {
                                old.latitude != location.latitude
                                    || old.longitude != location.longitude
                            })
                            .unwrap_or(true);
                        data.location = Some(location.clone());
                        data.location_failures = 0;
                        data.last_location_attempt = Some(now);
                        if changed {
                            data.weather = None;
                            data.weather_language.clear();
                            data.weather_failures = 0;
                            data.last_weather_attempt = None;
                        }
                        Ok(changed)
                    })?;
                    self.slot
                        .retry
                        .lock()
                        .expect("weather retry mutex poisoned")
                        .remove("ip");
                    if changed {
                        self.slot.invalidate_locked();
                        (self.emit)(WeatherEvent::Invalidated(WeatherInvalidation {
                            generation: self.slot.generation(),
                            location: Some(location.clone()),
                        }));
                    }
                    Ok(FlightValue::Location(Some(location)))
                }
                Err(error) => {
                    self.remember_failure("ip", now);
                    let fallback = self.store.transaction(|data| {
                        data.location_failures = data.location_failures.saturating_add(1);
                        data.last_location_attempt = Some(now);
                        Ok(data.location.clone())
                    })?;
                    if fallback.is_some() {
                        Ok(FlightValue::Location(fallback))
                    } else {
                        Err(error)
                    }
                }
            }
        }
    }

    pub async fn location(&self) -> Result<Option<StoredLocation>, String> {
        let receiver = {
            let _commit = self.slot.commit.lock().map_err(|e| e.to_string())?;
            let data = self.store.data.lock().map_err(|e| e.to_string())?;
            let now = chrono::Utc::now().timestamp();
            if !self.enabled()
                || data
                    .location
                    .as_ref()
                    .is_some_and(|loc| !crate::services::location::is_expired(loc, now))
            {
                return Ok(data.location.clone());
            }
            if in_backoff(data.location_failures, data.last_location_attempt, now)
                || self.memory_backoff("ip", now)
            {
                return data
                    .location
                    .clone()
                    .map(Some)
                    .ok_or_else(|| "Location retry backoff".into());
            }
            let generation = self.slot.generation();
            self.flight(format!("ip:{generation}"), generation, None)
        };
        match Self::wait(receiver).await? {
            FlightValue::Location(location) => Ok(location),
            _ => unreachable!(),
        }
    }

    pub async fn get(&self, language: &str, force: bool) -> Result<WeatherReport, String> {
        let language = if language.to_ascii_lowercase().starts_with("zh") {
            "zh"
        } else {
            "en"
        }
        .to_string();
        if let Err(error) = self.location().await {
            let _commit = self.slot.commit.lock().map_err(|e| e.to_string())?;
            let data = self.store.data.lock().map_err(|e| e.to_string())?;
            // Re-read after the failure: an intervening location change may have
            // cleared the old city's cache, which must never be resurrected.
            if let Some(weather) = &data.weather {
                return Ok(WeatherReport {
                    data: weather.clone(),
                    from_cache: true,
                    stale: true,
                    generation: self.slot.generation(),
                    language: if data.weather_language.is_empty() {
                        "en".into()
                    } else {
                        data.weather_language.clone()
                    },
                    location: data.location.clone(),
                });
            }
            return Err(error);
        }
        let receiver = {
            let _commit = self.slot.commit.lock().map_err(|e| e.to_string())?;
            let data = self.store.data.lock().map_err(|e| e.to_string())?;
            let now = chrono::Utc::now().timestamp();
            let generation = self.slot.generation();
            let cache_language = if data.weather_language.is_empty() {
                "en"
            } else {
                &data.weather_language
            };
            let stale = data
                .weather
                .as_ref()
                .is_none_or(|weather| is_stale(weather.fetched_at, now))
                || cache_language != language;
            let allowed = self.enabled()
                && !in_backoff(data.weather_failures, data.last_weather_attempt, now)
                && !self.memory_backoff("weather", now);
            let receiver = if allowed && (force || stale) {
                let location = data.location.clone().ok_or("Location unavailable")?;
                Some(self.flight(
                    format!("weather:{generation}:{language}"),
                    generation,
                    Some((location, language.clone())),
                ))
            } else {
                None
            };
            if let Some(weather) = &data.weather {
                return Ok(WeatherReport {
                    data: weather.clone(),
                    from_cache: true,
                    stale: stale || !self.enabled(),
                    generation,
                    language: cache_language.into(),
                    location: data.location.clone(),
                });
            }
            receiver.ok_or_else(|| {
                if self.enabled() {
                    "Weather retry backoff"
                } else {
                    "Weather or network is disabled"
                }
                .to_string()
            })?
        };
        match Self::wait(receiver).await? {
            FlightValue::Weather(report) => Ok(report),
            _ => unreachable!(),
        }
    }
}

const CACHE_TTL_SECONDS: i64 = 30 * 60;
const MAX_BACKOFF_SECONDS: i64 = 30 * 60;

pub fn is_stale(fetched_at: i64, now: i64) -> bool {
    now - fetched_at >= CACHE_TTL_SECONDS
}

pub fn in_backoff(failures: u32, last_attempt: Option<i64>, now: i64) -> bool {
    failures > 0
        && last_attempt
            .map(|t| now - t < backoff_seconds(failures))
            .unwrap_or(false)
}

pub async fn fetch_fresh(
    client: &reqwest::Client,
    location: &StoredLocation,
    language: &str,
) -> Result<CachedWeather, String> {
    if location.source == "manual" {
        let mut weather = open_meteo::fetch(client, location).await?;
        weather.location_label = location.label.clone();
        return Ok(weather);
    }
    let (weather, label) = tokio::join!(
        open_meteo::fetch(client, location),
        reverse_geocode::resolve_label(client, location.latitude, location.longitude, language)
    );
    let mut weather = weather?;
    if let Ok(label) = label {
        weather.location_label = label;
    }
    Ok(weather)
}

pub fn record_failure(store: &Store, now: i64) -> Result<(), String> {
    store.transaction(|data| {
        data.weather_failures = data.weather_failures.saturating_add(1);
        data.last_weather_attempt = Some(now);
        Ok(())
    })
}

fn backoff_seconds(failures: u32) -> i64 {
    let shift = failures.saturating_sub(1).min(10);
    (60 << shift).min(MAX_BACKOFF_SECONDS)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{atomic::AtomicUsize, Mutex};

    struct Fixture {
        state: AppState,
        runtime: WeatherRuntime,
        events: Arc<Mutex<Vec<WeatherEvent>>>,
    }

    impl Fixture {
        fn new(fetch_weather: WeatherFetch, fetch_location: LocationFetch) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("calendar-weather-runtime-{}", uuid::Uuid::new_v4()));
            let state = AppState::new(dir);
            let events = Arc::new(Mutex::new(Vec::new()));
            let output = events.clone();
            let runtime = WeatherRuntime {
                store: state.store.clone(),
                slot: state.weather_task.clone(),
                weather_enabled: state.weather_flag(),
                network_enabled: state.network_flag(),
                fetch_weather,
                fetch_location,
                emit: Arc::new(move |event| output.lock().unwrap().push(event)),
            };
            Self {
                state,
                runtime,
                events,
            }
        }

        fn manual(&self, label: &str) {
            self.runtime
                .mutate(|data| {
                    data.location = Some(crate::services::location::manual(1.0, 2.0, label.into()));
                    data.weather = None;
                    Ok(())
                })
                .unwrap();
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.state.store.dir);
        }
    }

    fn weather(label: String) -> CachedWeather {
        CachedWeather {
            temperature: 20.0,
            apparent_temperature: None,
            weather_code: 0,
            description: "Clear".into(),
            icon: "sun".into(),
            wind_speed: None,
            humidity: None,
            is_day: true,
            location_label: label,
            fetched_at: chrono::Utc::now().timestamp(),
            forecast: Vec::new(),
        }
    }

    fn no_ip() -> LocationFetch {
        Arc::new(|| Box::pin(async { panic!("unexpected external location lookup") }))
    }

    async fn wait_for(counter: &AtomicUsize, expected: usize) {
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while counter.load(Ordering::SeqCst) < expected {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn cold_weather_and_ip_are_single_flight_with_generation_events() {
        let weather_calls = Arc::new(AtomicUsize::new(0));
        let ip_calls = Arc::new(AtomicUsize::new(0));
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        let calls = weather_calls.clone();
        let release = gate.clone();
        let ips = ip_calls.clone();
        let fixture = Fixture::new(
            Arc::new(move |location, _| {
                calls.fetch_add(1, Ordering::SeqCst);
                let gate = release.clone();
                Box::pin(async move {
                    let _permit = gate.acquire().await.unwrap();
                    Ok(weather(location.label))
                })
            }),
            Arc::new(move || {
                ips.fetch_add(1, Ordering::SeqCst);
                Box::pin(async {
                    Ok(StoredLocation {
                        latitude: 1.0,
                        longitude: 2.0,
                        label: "IP".into(),
                        source: "ip".into(),
                        fetched_at: None,
                    })
                })
            }),
        );
        let a = fixture.runtime.clone();
        let first = tokio::spawn(async move { a.get("zh_CN", false).await });
        let b = fixture.runtime.clone();
        let second = tokio::spawn(async move { b.get("zh-CN", false).await });
        wait_for(&weather_calls, 1).await;
        gate.add_permits(2);
        let first = first.await.unwrap().unwrap();
        let second = second.await.unwrap().unwrap();
        assert_eq!(weather_calls.load(Ordering::SeqCst), 1);
        assert_eq!(ip_calls.load(Ordering::SeqCst), 1);
        assert_eq!(first.generation, second.generation);
        assert_eq!(first.generation, 1);
        assert_eq!(first.language, "zh");
        let payload = serde_json::to_value(&first).unwrap();
        assert_eq!(payload["location"]["source"], "ip");
        assert!(payload["location"]["fetched_at"].is_number());
        let events = fixture.events.lock().unwrap();
        assert!(matches!(&events[0], WeatherEvent::Invalidated(event) if event.generation == 1));
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, WeatherEvent::Refreshed(_)))
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn cold_failure_and_force_obey_backoff() {
        let calls = Arc::new(AtomicUsize::new(0));
        let output = calls.clone();
        let fixture = Fixture::new(
            Arc::new(move |_, _| {
                output.fetch_add(1, Ordering::SeqCst);
                Box::pin(async { Err("provider offline".into()) })
            }),
            no_ip(),
        );
        fixture.manual("Manual");
        assert!(fixture.runtime.get("en", false).await.is_err());
        for force in [false, true, true] {
            assert!(fixture.runtime.get("en", force).await.is_err());
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(fixture.state.store.data.lock().unwrap().weather_failures, 1);
    }

    #[tokio::test]
    async fn manual_mutation_cancels_old_weather_without_cancelling_new_fetch() {
        let calls = Arc::new(AtomicUsize::new(0));
        let output = calls.clone();
        let fixture = Fixture::new(
            Arc::new(move |location, _| {
                output.fetch_add(1, Ordering::SeqCst);
                Box::pin(async move {
                    if location.label == "Old" {
                        std::future::pending::<()>().await;
                    }
                    Ok(weather(location.label))
                })
            }),
            no_ip(),
        );
        fixture.manual("Old");
        let runtime = fixture.runtime.clone();
        let old = tokio::spawn(async move { runtime.get("en", false).await });
        wait_for(&calls, 1).await;
        fixture.manual("New");
        let report = fixture.runtime.get("en", false).await.unwrap();
        assert!(tokio::time::timeout(std::time::Duration::from_secs(3), old)
            .await
            .unwrap()
            .unwrap()
            .is_err());
        assert_eq!(report.data.location_label, "New");
        assert_eq!(report.generation, 2);
        let events = fixture.events.lock().unwrap();
        assert!(events.iter().all(|event| !matches!(event, WeatherEvent::Refreshed(report) if report.data.location_label == "Old")));
    }

    #[tokio::test]
    async fn disabling_network_cancels_cold_request_and_blocks_ip() {
        let calls = Arc::new(AtomicUsize::new(0));
        let output = calls.clone();
        let fixture = Fixture::new(
            Arc::new(move |_, _| {
                output.fetch_add(1, Ordering::SeqCst);
                Box::pin(std::future::pending())
            }),
            no_ip(),
        );
        fixture.manual("Old");
        let runtime = fixture.runtime.clone();
        let old = tokio::spawn(async move { runtime.get("en", false).await });
        wait_for(&calls, 1).await;
        fixture.state.set_runtime_preferences(true, false).unwrap();
        assert!(tokio::time::timeout(std::time::Duration::from_secs(3), old)
            .await
            .unwrap()
            .unwrap()
            .is_err());
        fixture
            .runtime
            .mutate(|data| {
                data.location = None;
                Ok(())
            })
            .unwrap();
        assert!(fixture.runtime.location().await.unwrap().is_none());
        assert!(fixture.runtime.get("en", true).await.is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(fixture.state.store.data.lock().unwrap().weather.is_none());
    }

    #[tokio::test]
    async fn ip_old_schema_expires_failure_falls_back_and_manual_is_permanent() {
        let old: StoredLocation =
            serde_json::from_str(r#"{"latitude":1,"longitude":2,"label":"Old","source":"ip"}"#)
                .unwrap();
        let now = chrono::Utc::now().timestamp();
        assert!(crate::services::location::is_expired(&old, now));
        let mut fresh = old.clone();
        fresh.fetched_at = Some(now);
        assert!(!crate::services::location::is_expired(&fresh, now));
        assert!(crate::services::location::is_expired(
            &fresh,
            now + 6 * 3600
        ));
        let manual = crate::services::location::manual(1.0, 2.0, "Manual".into());
        assert!(!crate::services::location::is_expired(&manual, i64::MAX));
        let calls = Arc::new(AtomicUsize::new(0));
        let output = calls.clone();
        let fixture = Fixture::new(
            Arc::new(|_, _| Box::pin(async { unreachable!() })),
            Arc::new(move || {
                output.fetch_add(1, Ordering::SeqCst);
                Box::pin(async { Err("IP offline".into()) })
            }),
        );
        fixture
            .state
            .store
            .transaction(|data| {
                data.location = Some(old);
                Ok(())
            })
            .unwrap();
        for _ in 0..3 {
            assert_eq!(
                fixture.runtime.location().await.unwrap().unwrap().label,
                "Old"
            );
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        fixture.manual("Manual");
        assert_eq!(
            fixture.runtime.location().await.unwrap().unwrap().label,
            "Manual"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        fixture
            .state
            .store
            .transaction(|data| {
                data.location = None;
                Ok(())
            })
            .unwrap();
        assert!(fixture.runtime.location().await.is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn different_languages_do_not_swallow_new_requests_and_force_refreshes_fresh_cache() {
        let calls = Arc::new(AtomicUsize::new(0));
        let output = calls.clone();
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        let release = gate.clone();
        let fixture = Fixture::new(
            Arc::new(move |_, language| {
                output.fetch_add(1, Ordering::SeqCst);
                let gate = release.clone();
                Box::pin(async move {
                    let _permit = gate.acquire().await.unwrap();
                    Ok(weather(language))
                })
            }),
            no_ip(),
        );
        fixture.manual("Manual");
        let runtime = fixture.runtime.clone();
        let english = tokio::spawn(async move { runtime.get("en", false).await });
        wait_for(&calls, 1).await;
        let runtime = fixture.runtime.clone();
        let chinese = tokio::spawn(async move { runtime.get("zh", false).await });
        wait_for(&calls, 2).await;
        gate.add_permits(2);
        assert_eq!(english.await.unwrap().unwrap().language, "en");
        assert_eq!(chinese.await.unwrap().unwrap().language, "zh");
        let language = fixture
            .state
            .store
            .data
            .lock()
            .unwrap()
            .weather_language
            .clone();
        fixture.runtime.get(&language, false).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        let cached = fixture.runtime.get(&language, true).await.unwrap();
        assert!(cached.from_cache);
        wait_for(&calls, 3).await;
        // Join the already-running background refresh instead of issuing another.
        let receiver = fixture
            .runtime
            .slot
            .flights
            .lock()
            .unwrap()
            .values()
            .next()
            .unwrap()
            .clone();
        gate.add_permits(1);
        WeatherRuntime::wait(receiver).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn save_failure_never_invalidates_or_emits_success() {
        let fixture = Fixture::new(
            Arc::new(|loc, _| Box::pin(async move { Ok(weather(loc.label)) })),
            no_ip(),
        );
        fixture.manual("Manual");
        fixture.events.lock().unwrap().clear();
        let generation = fixture.runtime.slot.generation();
        let staging = fixture.state.store.dir.join("calendar-data.json.tmp");
        std::fs::create_dir(&staging).unwrap();
        assert!(fixture
            .runtime
            .mutate(|data| {
                data.location = None;
                Ok(())
            })
            .is_err());
        assert_eq!(fixture.runtime.slot.generation(), generation);
        assert!(fixture.runtime.get("en", false).await.is_err());
        assert!(fixture.events.lock().unwrap().is_empty());
        assert!(fixture.state.store.data.lock().unwrap().weather.is_none());
        assert_eq!(
            fixture
                .state
                .store
                .data
                .lock()
                .unwrap()
                .location
                .as_ref()
                .unwrap()
                .label,
            "Manual"
        );
        std::fs::remove_dir(staging).unwrap();
        assert!(fixture.runtime.get("en", false).await.is_ok());
        assert!(matches!(
            fixture.events.lock().unwrap().last(),
            Some(WeatherEvent::Refreshed(_))
        ));
    }

    #[tokio::test]
    async fn cold_ip_failure_is_deduplicated_and_backed_off_without_cache() {
        let calls = Arc::new(AtomicUsize::new(0));
        let output = calls.clone();
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        let release = gate.clone();
        let fixture = Fixture::new(
            Arc::new(|_, _| Box::pin(async { panic!("weather must not start") })),
            Arc::new(move || {
                output.fetch_add(1, Ordering::SeqCst);
                let gate = release.clone();
                Box::pin(async move {
                    let _permit = gate.acquire().await.unwrap();
                    Err("IP offline".into())
                })
            }),
        );
        let a = fixture.runtime.clone();
        let first = tokio::spawn(async move { a.get("en", false).await });
        let b = fixture.runtime.clone();
        let second = tokio::spawn(async move { b.location().await });
        wait_for(&calls, 1).await;
        gate.add_permits(2);
        assert!(first.await.unwrap().is_err());
        assert!(second.await.unwrap().is_err());
        assert!(fixture.runtime.get("en", true).await.is_err());
        assert!(fixture.runtime.location().await.is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            fixture.state.store.data.lock().unwrap().location_failures,
            1
        );
    }

    #[tokio::test]
    async fn provider_failure_keeps_memory_backoff_when_failure_cannot_be_saved() {
        for ip in [false, true] {
            let calls = Arc::new(AtomicUsize::new(0));
            let weather_calls = calls.clone();
            let ip_calls = calls.clone();
            let fixture = Fixture::new(
                Arc::new(move |_, _| {
                    weather_calls.fetch_add(1, Ordering::SeqCst);
                    Box::pin(async { Err("provider offline".into()) })
                }),
                Arc::new(move || {
                    ip_calls.fetch_add(1, Ordering::SeqCst);
                    Box::pin(async { Err("IP offline".into()) })
                }),
            );
            if !ip {
                fixture.manual("Manual");
            }
            fixture.events.lock().unwrap().clear();
            let staging = fixture.state.store.dir.join("calendar-data.json.tmp");
            std::fs::create_dir(&staging).unwrap();
            assert!(fixture.runtime.get("en", false).await.is_err());
            assert!(fixture.runtime.get("en", true).await.is_err());
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            assert!(!fixture.state.store.health().last_write_ok);
            assert!(fixture.events.lock().unwrap().is_empty());
            let data = fixture.state.store.data.lock().unwrap();
            assert_eq!(data.weather_failures, 0);
            assert_eq!(data.location_failures, 0);
            drop(data);
            std::fs::remove_dir(staging).unwrap();
        }
    }

    #[tokio::test]
    async fn expired_ip_write_failure_still_serves_current_weather_cache_without_resurrection() {
        let ip_calls = Arc::new(AtomicUsize::new(0));
        let calls = ip_calls.clone();
        let fixture = Fixture::new(
            Arc::new(|_, _| Box::pin(async { panic!("fresh weather must not start") })),
            Arc::new(move || {
                calls.fetch_add(1, Ordering::SeqCst);
                Box::pin(async { Err("IP offline".into()) })
            }),
        );
        fixture
            .state
            .store
            .transaction(|data| {
                data.location = Some(StoredLocation {
                    latitude: 1.0,
                    longitude: 2.0,
                    label: "Old".into(),
                    source: "ip".into(),
                    fetched_at: None,
                });
                data.weather = Some(weather("Old".into()));
                data.weather_language = "en".into();
                Ok(())
            })
            .unwrap();
        let staging = fixture.state.store.dir.join("calendar-data.json.tmp");
        std::fs::create_dir(&staging).unwrap();
        let cached = fixture.runtime.get("en", false).await.unwrap();
        assert!(cached.stale && cached.from_cache);
        assert_eq!(cached.data.location_label, "Old");
        assert!(!fixture.state.store.health().last_write_ok);
        assert!(fixture.runtime.get("en", false).await.is_ok());
        assert_eq!(ip_calls.load(Ordering::SeqCst), 1);
        std::fs::remove_dir(staging).unwrap();
        fixture
            .runtime
            .mutate(|data| {
                data.weather = None;
                data.location = None;
                Ok(())
            })
            .unwrap();
        assert!(fixture.runtime.get("en", false).await.is_err());
        assert_eq!(ip_calls.load(Ordering::SeqCst), 1);
        assert!(fixture
            .events
            .lock()
            .unwrap()
            .iter()
            .all(|event| !matches!(event, WeatherEvent::Refreshed(_))));
    }

    #[tokio::test]
    async fn cancellation_before_task_poll_does_not_lose_wakeup_or_start_provider() {
        let calls = Arc::new(AtomicUsize::new(0));
        let output = calls.clone();
        let fixture = Fixture::new(
            Arc::new(move |loc, _| {
                output.fetch_add(1, Ordering::SeqCst);
                Box::pin(async move { Ok(weather(loc.label)) })
            }),
            no_ip(),
        );
        fixture.manual("Old");
        // Keep commit locked until the mutation has persisted and invalidated:
        // the worker cannot commit even if its runtime polls on another thread.
        let receiver = {
            let _commit = fixture.runtime.slot.commit.lock().unwrap();
            let generation = fixture.runtime.slot.generation();
            let receiver = fixture.runtime.flight(
                format!("weather:{generation}:en"),
                generation,
                Some((
                    crate::services::location::manual(1.0, 2.0, "Old".into()),
                    "en".into(),
                )),
            );
            fixture
                .state
                .store
                .transaction(|data| {
                    data.location = Some(crate::services::location::manual(1.0, 2.0, "New".into()));
                    Ok(())
                })
                .unwrap();
            fixture.runtime.slot.invalidate_locked();
            receiver
        };
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            WeatherRuntime::wait(receiver),
        )
        .await
        .unwrap();
        assert!(result.is_err());
        assert!(fixture.state.store.data.lock().unwrap().weather.is_none());
        assert!(fixture
            .events
            .lock()
            .unwrap()
            .iter()
            .all(|e| !matches!(e, WeatherEvent::Refreshed(_))));
    }

    #[tokio::test]
    async fn ip_save_failure_preserves_old_location_generation_and_events() {
        let fixture = Fixture::new(
            Arc::new(|_, _| Box::pin(async { unreachable!() })),
            Arc::new(|| {
                Box::pin(async {
                    Ok(StoredLocation {
                        latitude: 3.0,
                        longitude: 4.0,
                        label: "New".into(),
                        source: "ip".into(),
                        fetched_at: None,
                    })
                })
            }),
        );
        fixture
            .state
            .store
            .transaction(|data| {
                data.location = Some(StoredLocation {
                    latitude: 1.0,
                    longitude: 2.0,
                    label: "Old".into(),
                    source: "ip".into(),
                    fetched_at: None,
                });
                Ok(())
            })
            .unwrap();
        let generation = fixture.runtime.slot.generation();
        let staging = fixture.state.store.dir.join("calendar-data.json.tmp");
        std::fs::create_dir(staging).unwrap();
        assert!(fixture.runtime.location().await.is_err());
        assert_eq!(fixture.runtime.slot.generation(), generation);
        assert_eq!(
            fixture
                .state
                .store
                .data
                .lock()
                .unwrap()
                .location
                .as_ref()
                .unwrap()
                .label,
            "Old"
        );
        assert!(fixture.events.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn manual_location_during_ip_resolution_cancels_old_lookup_and_preserves_label() {
        let calls = Arc::new(AtomicUsize::new(0));
        let output = calls.clone();
        let fixture = Fixture::new(
            Arc::new(|loc, _| Box::pin(async move { Ok(weather(loc.label)) })),
            Arc::new(move || {
                output.fetch_add(1, Ordering::SeqCst);
                Box::pin(std::future::pending())
            }),
        );
        let runtime = fixture.runtime.clone();
        let old = tokio::spawn(async move { runtime.get("en", false).await });
        wait_for(&calls, 1).await;
        fixture.manual("Custom label");
        assert!(tokio::time::timeout(std::time::Duration::from_secs(3), old)
            .await
            .unwrap()
            .unwrap()
            .is_err());
        let report = fixture.runtime.get("en", false).await.unwrap();
        assert_eq!(report.location.unwrap().source, "manual");
        assert_eq!(report.data.location_label, "Custom label");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            fixture.state.store.data.lock().unwrap().location_failures,
            0
        );
    }

    #[test]
    fn failure_record_and_clear_report_errors_and_recover() {
        let fixture = Fixture::new(Arc::new(|_, _| Box::pin(async { unreachable!() })), no_ip());
        let dir = fixture.state.store.dir.clone();
        let store = &fixture.state.store;
        store
            .transaction(|data| {
                data.weather = Some(CachedWeather {
                    temperature: 20.0,
                    apparent_temperature: None,
                    weather_code: 0,
                    description: "Clear".into(),
                    icon: "sun".into(),
                    wind_speed: None,
                    humidity: None,
                    is_day: true,
                    location_label: "Test".into(),
                    fetched_at: 1,
                    forecast: Vec::new(),
                });
                Ok(())
            })
            .unwrap();
        record_failure(&store, 10).unwrap();
        let tmp = dir.join("calendar-data.json.tmp");
        std::fs::create_dir(&tmp).unwrap();
        assert!(record_failure(&store, 20).is_err());
        assert!(fixture.runtime.clear_cache().is_err());
        assert!(fixture.events.lock().unwrap().is_empty());
        assert_eq!(fixture.runtime.slot.generation(), 0);
        {
            let data = store.data.lock().unwrap();
            assert!(data.weather.is_some());
            assert_eq!(data.weather_failures, 1);
            assert_eq!(data.last_weather_attempt, Some(10));
        }
        assert!(!store.health().last_write_ok);
        std::fs::remove_dir(&tmp).unwrap();
        record_failure(&store, 30).unwrap();
        assert_eq!(store.data.lock().unwrap().weather_failures, 2);
        fixture.runtime.clear_cache().unwrap();
        assert!(
            matches!(fixture.events.lock().unwrap().last(), Some(WeatherEvent::Invalidated(event)) if event.generation == 1)
        );
        assert!(store.health().last_write_ok);
        let saved = Store::open(dir.clone());
        let data = saved.data.lock().unwrap();
        assert!(data.weather.is_none());
        assert_eq!(data.weather_failures, 2);
        assert_eq!(data.last_weather_attempt, Some(30));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
