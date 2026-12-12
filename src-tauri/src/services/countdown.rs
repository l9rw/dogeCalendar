use std::collections::HashMap;
use std::time::Duration;

use chrono::{Local, NaiveDate, TimeZone};
use keyring::Entry;
use reqwest::{redirect::Policy, Client, Url};
use serde::Deserialize;
use serde_json::json;

use crate::domain::{CountdownRecord, DeliveryResult, MissedPolicy, NotificationConfig, StoreData};
use crate::services::recurrence::{next_occurrence, previous_occurrence, Repeat};
use crate::services::store::Store;

pub trait SecretStore: Send + Sync {
    fn get(&self, name: &str) -> Result<Option<String>, String>;
    fn set(&self, name: &str, value: Option<&str>) -> Result<(), String>;
}

#[derive(Clone, Copy)]
pub struct OsSecretStore;

impl SecretStore for OsSecretStore {
    fn get(&self, name: &str) -> Result<Option<String>, String> {
        read_key(name)
    }

    fn set(&self, name: &str, value: Option<&str>) -> Result<(), String> {
        write_key(name, value)
    }
}

const SERVICE: &str = "dogeCalendar.countdown";
pub const MAX_EVENTS: usize = 100;
const MAX_RESPONSE_BYTES: usize = 64 * 1024;

pub fn credential(service: &str) -> Result<Entry, String> {
    Entry::new(SERVICE, service).map_err(|_| "Credential store unavailable".to_string())
}

pub fn read_key(service: &str) -> Result<Option<String>, String> {
    match credential(service)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err("Credential store unavailable".into()),
    }
}

pub fn write_key(service: &str, value: Option<&str>) -> Result<(), String> {
    let entry = credential(service)?;
    match value {
        Some(value) if !value.is_empty() => entry
            .set_password(value)
            .map_err(|_| "Could not save credential".to_string()),
        _ => match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("Could not clear credential".into()),
        },
    }
}

pub fn validate_title(title: &str) -> Result<(), String> {
    let count = title.chars().count();
    if count == 0 || count > 100 || title.trim().is_empty() {
        return Err("Title must contain 1 to 100 characters".into());
    }
    Ok(())
}

pub fn validate_target(target_at: i64, now: i64) -> Result<(), String> {
    if target_at <= now || target_at > 253_402_300_799 {
        return Err("Target time must be in the future and no later than year 9999".into());
    }
    Ok(())
}

pub fn validate_schedule(target_at: i64, repeat: Repeat, lead_seconds: i64, now: i64) -> Result<(), String> {
    if !matches!(lead_seconds, 0 | 60 | 300 | 900 | 86400) {
        return Err("Invalid reminder lead time".into());
    }
    if target_at > 253_402_300_799
        || (repeat == Repeat::None && validate_target(target_at, now).is_err())
        || next_occurrence(target_at, repeat, now).is_none()
    {
        return Err("Target must have a future occurrence no later than year 9999".into());
    }
    Ok(())
}

pub fn save_event(store: &Store, id: Option<String>, title: String, target_at: i64,
    language: String, lead_seconds: i64, repeat: Repeat, missed_policy: MissedPolicy, now: i64,
) -> Result<bool, String> {
    validate_title(&title)?;
    if language != "zh" && language != "en" {
        return Err("Language must be zh or en".into());
    }
    validate_schedule(target_at, repeat, lead_seconds, now)?;
    let editing = id.is_some();
    let id = id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    {
        let data = store.data.lock().map_err(|_| "Store unavailable")?;
        if data.countdowns.iter().any(|event| event.id == id && event.title == title
            && event.target_at == target_at && event.language == language
            && event.lead_seconds == lead_seconds && event.repeat == repeat
            && event.missed_policy == missed_policy) {
            return Ok(false);
        }
    }
    store.transaction(|data| {
        if let Some(event) = data.countdowns.iter_mut().find(|event| event.id == id) {
            let rescheduled = event.target_at != target_at || event.repeat != repeat
                || event.lead_seconds != lead_seconds;
            event.generation = event.generation.wrapping_add(1);
            event.title = title;
            event.language = language;
            event.target_at = target_at;
            event.repeat = repeat;
            event.lead_seconds = lead_seconds;
            event.missed_policy = missed_policy;
            if rescheduled {
                event.scheduled_from = now;
                event.last_processed_at = previous_occurrence(target_at, repeat, now.saturating_sub(1));
                event.reminded_at = None;
                event.missed = false;
                event.delivery_results.clear();
            } else {
                for result in &mut event.delivery_results {
                    if result.status == "pending" { result.status = "failed:interrupted".into(); }
                }
            }
        } else {
            if editing { return Err("Countdown event no longer exists".into()); }
            if data.countdowns.len() >= MAX_EVENTS { return Err("At most 100 countdown events are allowed".into()); }
            data.countdowns.push(CountdownRecord {
                id, title, target_at, language, lead_seconds, repeat, missed_policy,
                missed: false, scheduled_from: now,
                last_processed_at: previous_occurrence(target_at, repeat, now.saturating_sub(1)),
                reminded_at: None, delivery_results: Vec::new(), generation: 0,
            });
        }
        Ok(true)
    })
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct CountdownOccurrence {
    pub id: String,
    pub title: String,
    pub target_at: i64,
}

#[derive(Debug, serde::Serialize)]
pub struct CountdownCalendar {
    pub occurrences: Vec<CountdownOccurrence>,
    pub next: Option<CountdownOccurrence>,
}

pub fn calendar(events: &[CountdownRecord], start: &str, end: &str, now: i64) -> Result<CountdownCalendar, String> {
    let parse = |value: &str| -> Result<NaiveDate, String> {
        let date = NaiveDate::parse_from_str(value, "%Y-%m-%d").map_err(|_| "Invalid local date")?;
        if date.format("%Y-%m-%d").to_string() != value { return Err("Invalid local date".into()); }
        Ok(date)
    };
    let start = parse(start)?;
    let end = parse(end)?;
    if end < start || (end - start).num_days() >= 62 { return Err("Calendar range must contain 1 to 62 days".into()); }
    // Use a UTC envelope then filter local dates: midnight can be ambiguous or absent
    // in real time zones, and a local day need not contain 86400 seconds.
    let lower = start.and_hms_opt(0, 0, 0).ok_or("Invalid date")?.and_utc().timestamp() - 86400;
    let upper = end.succ_opt().ok_or("Invalid date")?.and_hms_opt(0, 0, 0).ok_or("Invalid date")?.and_utc().timestamp() + 86400;
    let mut occurrences = Vec::new();
    let mut next: Option<CountdownOccurrence> = None;
    for event in events {
        let occurrence = |target_at| CountdownOccurrence { id: event.id.clone(), title: event.title.clone(), target_at };
        if let Some(at) = next_occurrence(event.target_at, event.repeat, now) {
            if next.as_ref().is_none_or(|old| (at, &event.id) < (old.target_at, &old.id)) {
                next = Some(occurrence(at));
            }
        }
        let mut cursor = lower;
        while let Some(at) = next_occurrence(event.target_at, event.repeat, cursor) {
            if at >= upper { break; }
            if let Some(date) = Local.timestamp_opt(at, 0).single().map(|date| date.date_naive()) {
                if date >= start && date <= end { occurrences.push(occurrence(at)); }
            }
            let Some(after) = at.checked_add(1) else { break; };
            cursor = after;
        }
    }
    occurrences.sort_by(|a, b| (a.target_at, &a.id).cmp(&(b.target_at, &b.id)));
    Ok(CountdownCalendar { occurrences, next })
}

pub fn clear_expired(store: &Store, now: i64) -> Result<usize, String> {
    let expired = |event: &CountdownRecord| next_occurrence(event.target_at, event.repeat, now).is_none();
    if !store.data.lock().map_err(|_| "Store unavailable")?.countdowns.iter().any(expired) { return Ok(0); }
    store.transaction(|data| {
        let before = data.countdowns.len();
        data.countdowns.retain(|event| !expired(event));
        Ok(before - data.countdowns.len())
    })
}

pub fn parse_bark_server(server: &str) -> Result<Url, String> {
    let server = server.trim().trim_end_matches('/');
    let parsed =
        Url::parse(server).map_err(|_| "Bark server must be a valid HTTPS URL".to_string())?;
    if parsed.scheme() != "https"
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("Bark server must be a valid HTTPS URL without credentials or query".into());
    }
    Ok(parsed)
}

pub fn bark_url(server: &str) -> Result<Url, String> {
    let mut url = parse_bark_server(server)?;
    url.set_path(&format!("{}/push", url.path().trim_end_matches('/')));
    Ok(url)
}

pub fn parse_serverchan_key(key: &str) -> Result<String, String> {
    if key.len() > 512 {
        return Err("Invalid ServerChan 3 SendKey".into());
    }
    let Some(rest) = key.strip_prefix("sctp") else {
        return Err("ServerChan SendKey must begin with sctp".into());
    };
    let uid: String = rest.chars().take_while(char::is_ascii_digit).collect();
    if uid.is_empty()
        || uid.len() > 20
        || rest
            .get(uid.len()..)
            .is_none_or(|tail| tail.strip_prefix('t').is_none_or(str::is_empty))
    {
        return Err("Invalid ServerChan 3 SendKey".into());
    }
    if !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("Invalid ServerChan 3 SendKey".into());
    }
    Ok(uid)
}

pub fn serverchan_url(key: &str) -> Result<Url, String> {
    let uid = parse_serverchan_key(key)?;
    Url::parse(&format!("https://{uid}.push.ft07.com/send/{key}.send"))
        .map_err(|_| "Invalid ServerChan 3 SendKey".to_string())
}

#[derive(Deserialize)]
struct BarkResponse {
    code: Option<i64>,
}

pub fn bark_success(body: &[u8]) -> bool {
    serde_json::from_slice::<BarkResponse>(body)
        .ok()
        .and_then(|value| value.code)
        == Some(200)
}

pub fn provider_success(status: reqwest::StatusCode, provider: &str, body: &[u8]) -> bool {
    if !status.is_success() {
        return false;
    }
    if provider == "bark" {
        bark_success(body)
    } else {
        provider == "serverchan"
    }
}

pub fn make_client() -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(8))
        .connect_timeout(Duration::from_secs(4))
        .redirect(Policy::none())
        .user_agent("dogeCalendar/0.1")
        .build()
        .map_err(|_| "Could not initialize notification network client".into())
}

pub async fn send_bark(
    client: &Client,
    server: &str,
    key: &str,
    title: &str,
    body: &str,
) -> Result<(), String> {
    let url = bark_url(server)?;
    send_bark_to_url(client, url, key, title, body).await
}

async fn send_bark_to_url(
    client: &Client,
    url: Url,
    key: &str,
    title: &str,
    body: &str,
) -> Result<(), String> {
    let response = client
        .post(url)
        .json(&json!({ "device_key": key, "title": title, "body": body }))
        .send()
        .await
        .map_err(|error| network_error(&error))?;
    let status = response.status();
    let bytes = read_response_bounded(response).await?;
    if provider_success(status, "bark", &bytes) {
        Ok(())
    } else {
        Err("Provider rejected the request".into())
    }
}

pub async fn send_serverchan(
    client: &Client,
    key: &str,
    title: &str,
    body: &str,
) -> Result<(), String> {
    let url = serverchan_url(key)?;
    let response = client
        .post(url)
        .json(&json!({ "title": title, "desp": body }))
        .send()
        .await
        .map_err(|error| network_error(&error))?;
    let status = response.status();
    // ServerChan 3 defines acceptance by the HTTP status; do not parse/drain the body.
    if status.is_success() {
        Ok(())
    } else {
        Err("Provider rejected the request".into())
    }
}

async fn read_response_bounded(mut response: reqwest::Response) -> Result<Vec<u8>, String> {
    if response
        .content_length()
        .is_some_and(|length| length > MAX_RESPONSE_BYTES as u64)
    {
        return Err("Invalid provider response".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Invalid provider response")?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
            return Err("Invalid provider response".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub fn config_snapshot(data: &StoreData) -> NotificationConfig {
    data.notification_config.clone()
}

fn processed_at(event: &CountdownRecord) -> Option<i64> {
    event.last_processed_at.or_else(|| event.reminded_at.map(|_| event.target_at))
}

/// A single consumer reads the latest store snapshot. notify_one retains a permit
/// for edits arriving between a scan and the next wait, even with an empty queue.
#[derive(Default)]
pub struct ScheduleSignal {
    changed: tokio::sync::Notify,
}

impl ScheduleSignal {
    pub fn events_changed(&self) {
        self.changed.notify_one();
    }

    #[cfg(target_os = "macos")]
    pub fn clock_changed(&self) {
        self.changed.notify_one();
    }

    pub async fn wait(&self, delay: Option<Duration>) -> bool {
        if let Some(delay) = delay {
            tokio::select! {
                biased;
                _ = self.changed.notified() => true,
                _ = tokio::time::sleep(delay) => false,
            }
        } else {
            self.changed.notified().await;
            true
        }
    }
}

#[derive(Default)]
pub struct Scheduler {
    cache: HashMap<String, (u64, Option<i64>, Option<i64>)>,
    last_tick: Option<i64>,
    cache_refreshed_at: Option<i64>,
    expected_wake: Option<i64>,
}

pub struct ClaimBatch {
    pub events: Vec<CountdownRecord>,
    pub changed: bool,
    pub next_due: Option<i64>,
}

impl Scheduler {
    pub fn invalidate(&mut self) {
        self.cache_refreshed_at = None;
    }

    /// Plan against wall time, including the fractional second, after dispatch.
    /// Only excess lateness counts as a suspension during an intentional long wait.
    pub fn plan_wait(
        &mut self,
        next_due: Option<i64>,
        now: Duration,
        max_wait: Duration,
    ) -> Option<Duration> {
        self.expected_wake = None;
        let due = next_due?;
        let remaining = Duration::from_secs(due.max(0) as u64).saturating_sub(now);
        let delay = if remaining.is_zero() {
            // Overlapping lead windows may already have a second occurrence due.
            Duration::from_millis(500)
        } else {
            remaining.min(max_wait)
        };
        let deadline = due.max(self.last_tick.unwrap_or(due));
        self.expected_wake = Some(deadline.min(now.saturating_add(delay).as_secs() as i64));
        Some(delay)
    }

    pub fn tick(&mut self, store: &Store, now: i64) -> Result<ClaimBatch, String> {
        // Keep the intended deadline for a retry if persisting this batch fails.
        let expected = self.expected_wake;
        let interrupted = self.last_tick.is_none_or(|last| {
            now < last || now.saturating_sub(expected.unwrap_or(last)) > 2
        });
        if interrupted || self.cache_refreshed_at.is_none_or(|last| now.saturating_sub(last) >= 60) {
            self.cache.clear();
            self.cache_refreshed_at = Some(now);
        }
        let mut updates = Vec::new();
        let mut next_due: Option<i64> = None;
        let mut schedule = |due: i64| next_due = Some(next_due.map_or(due, |next| next.min(due)));
        {
            let data = store.data.lock().map_err(|_| "Store unavailable")?;
            // Edits invalidate the entire cache. Also bound it during concurrent edits.
            if self.cache.len() != data.countdowns.len() { self.cache.clear(); }
            for event in &data.countdowns {
                let processed = processed_at(event);
                let entry = self.cache.entry(event.id.clone()).or_insert((u64::MAX, None, None));
                if entry.0 != event.generation || entry.1 != processed {
                    let cursor = processed.map_or(event.scheduled_from, |at| at.saturating_add(1).max(event.scheduled_from));
                    *entry = (event.generation, processed,
                        next_occurrence(event.target_at, event.repeat, cursor));
                }
                let Some(mut at) = entry.2 else { continue; };
                let due = at.saturating_sub(event.lead_seconds);
                if due > now {
                    schedule(due);
                    continue;
                }
                // A timezone change can move a reminder before the previous deadline.
                // Overlapping leads already due on the previous scan are still on time.
                let interrupted = interrupted || self.last_tick.is_some_and(|last| {
                    now.saturating_sub(due.max(last).max(event.scheduled_from)) > 2
                });
                // Overlapping lead windows must not skip the first imminent occurrence.
                // Only a genuine interruption coalesces an overdue backlog to its latest item.
                if interrupted && now > due && (event.scheduled_from < due || now > at) {
                    let Some(latest) = previous_occurrence(event.target_at, event.repeat, now.saturating_add(event.lead_seconds)) else { continue; };
                    at = latest;
                }
                if processed.is_some_and(|old| at <= old) || at < event.scheduled_from { continue; }
                let reminder = at.saturating_sub(event.lead_seconds);
                let missed = interrupted && now > reminder && (now > at || event.scheduled_from < reminder);
                updates.push((event.id.clone(), event.generation, processed, at, missed));
            }
        }
        if updates.is_empty() {
            self.last_tick = Some(now);
            self.expected_wake = None;
            return Ok(ClaimBatch { events: Vec::new(), changed: false, next_due });
        }
        let (events, changed) = store.transaction(|data| {
            let config = data.notification_config.clone();
            let mut events = Vec::new();
            let mut changed = false;
            for (id, generation, processed, at, missed) in &updates {
                let Some(event) = data.countdowns.iter_mut().find(|event| &event.id == id
                    && event.generation == *generation && processed_at(event) == *processed) else { continue; };
                event.last_processed_at = Some(*at);
                event.generation = event.generation.wrapping_add(1);
                event.missed = *missed;
                event.reminded_at = None;
                event.delivery_results.clear();
                changed = true;
                if event.repeat != Repeat::None {
                    if let Some(next) = next_occurrence(event.target_at, event.repeat, at.saturating_add(1)) {
                        schedule(next.saturating_sub(event.lead_seconds));
                    }
                }
                if *missed && event.missed_policy == MissedPolicy::Silent { continue; }
                event.reminded_at = Some(now);
                event.delivery_results.push(DeliveryResult { channel: "system".into(), status: "pending".into() });
                if config.bark_enabled {
                    event.delivery_results.push(DeliveryResult { channel: "bark".into(), status: "pending".into() });
                }
                if config.serverchan_enabled {
                    event.delivery_results.push(DeliveryResult { channel: "serverchan".into(), status: "pending".into() });
                }
                events.push(event.clone());
            }
            Ok((events, changed))
        })?;
        self.last_tick = Some(now);
        self.expected_wake = None;
        Ok(ClaimBatch { events, changed, next_due })
    }
}

pub fn claim_is_current(store: &Store, claimed: &CountdownRecord) -> bool {
    store.data.lock().ok().is_some_and(|data| {
        data.countdowns.iter().any(|event| {
            event.id == claimed.id
                && event.generation == claimed.generation
                && event.reminded_at == claimed.reminded_at
                && event.last_processed_at == claimed.last_processed_at
                && claimed.reminded_at.is_some()
        })
    })
}

#[cfg(test)]
fn claim_due(store: &Store, now: i64) -> Result<Vec<CountdownRecord>, String> {
    Ok(Scheduler::default().tick(store, now)?.events)
}

pub fn reconcile_interrupted(store: &Store) -> Result<bool, String> {
    let pending = {
        let data = store.data.lock().map_err(|_| "Store unavailable")?;
        data.countdowns.iter().any(|event| {
            event
                .delivery_results
                .iter()
                .any(|result| result.status == "pending")
        })
    };
    if !pending {
        return Ok(false);
    }
    store.transaction(|data| {
        let mut changed = false;
        for event in &mut data.countdowns {
            for result in &mut event.delivery_results {
                if result.status == "pending" {
                    result.status = "failed:interrupted".into();
                    changed = true;
                }
            }
        }
        Ok(changed)
    })
}

pub fn network_error(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "failed:timeout".into()
    } else {
        "failed:network".into()
    }
}

pub fn record_result(
    store: &Store,
    id: &str,
    generation: u64,
    reminded_at: i64,
    result: DeliveryResult,
) -> Result<bool, String> {
    let current = {
        let data = store.data.lock().map_err(|_| "Store unavailable")?;
        data.countdowns
            .iter()
            .find(|event| event.id == id)
            .is_some_and(|event| {
                event.generation == generation && event.reminded_at == Some(reminded_at)
            })
    };
    if !current {
        return Ok(false);
    }
    store.transaction(|data| {
        let Some(event) = data.countdowns.iter_mut().find(|event| event.id == id) else {
            return Ok(false);
        };
        if event.generation != generation || event.reminded_at != Some(reminded_at) {
            return Ok(false);
        }
        event
            .delivery_results
            .retain(|old| old.channel != result.channel);
        event.delivery_results.push(result);
        Ok(true)
    })
}

pub fn failure_status(error: &str) -> String {
    match error {
        "System notification permission denied" => "failed:permission_denied".into(),
        "Credential store unavailable"
        | "Bark device key is not configured"
        | "ServerChan SendKey is not configured" => "failed:credentials".into(),
        "Provider rejected the request" | "Invalid provider response" | "failed:http" => {
            "failed:api".into()
        }
        "Network access is disabled" => "network_disabled".into(),
        "Network request failed" | "failed:network" => "failed:network".into(),
        "failed:timeout" => "failed:timeout".into(),
        "failed:interrupted" => "failed:interrupted".into(),
        _ => "failed:configuration".into(),
    }
}

pub fn format_reminder_body(language: &str, target_at: i64) -> String {
    use chrono::{Local, TimeZone};
    let display = Local
        .timestamp_opt(target_at, 0)
        .single()
        .map(|date| date.format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_else(|| target_at.to_string());
    if language == "zh" {
        format!("事件时间：{display}")
    } else {
        format!("Event time: {display}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::path::PathBuf;

    // Only the destination is injected: exercise the same POST, bounded read and
    // acceptance path used by send_bark, without TLS fixtures or real providers.
    async fn mock_bark(reply: Vec<u8>) -> (Result<(), String>, Vec<u8>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!("http://{}/base/push", listener.local_addr().unwrap())).unwrap();
        listener.set_nonblocking(true).unwrap();
        let server = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            let mut socket = loop {
                match listener.accept() {
                    Ok((socket, _)) => break socket,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        assert!(std::time::Instant::now() < deadline, "Mock request timed out");
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("Mock accept failed: {error}"),
                }
            };
            // Accepted sockets can inherit the listener's nonblocking mode on macOS.
            socket.set_nonblocking(false).unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            socket.set_write_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut request = Vec::new();
            let mut buffer = [0; 4096];
            loop {
                let count = socket.read(&mut buffer).unwrap();
                assert!(count > 0, "Incomplete mock request");
                request.extend_from_slice(&buffer[..count]);
                if let Some(end) = request.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&request[..end]).to_ascii_lowercase();
                    let length: usize = headers.lines().find_map(|line| line.strip_prefix("content-length:"))
                        .unwrap().trim().parse().unwrap();
                    if request.len() >= end + 4 + length { break; }
                }
                assert!(request.len() < 8192, "Unexpectedly large mock request");
            }
            // Oversize replies may be rejected before the peer finishes writing.
            let _ = socket.write_all(&reply);
            request
        });
        let client = Client::builder().no_proxy().redirect(Policy::none())
            .timeout(Duration::from_secs(5)).build().unwrap();
        let result = send_bark_to_url(&client, url, "PRIVATE_DEVICE_KEY", "Title", "Body").await;
        (result, server.join().unwrap())
    }

    fn http_reply(status: &str, body: &[u8]) -> Vec<u8> {
        let mut reply = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).into_bytes();
        reply.extend_from_slice(body);
        reply
    }

    #[tokio::test]
    async fn bark_sender_requires_http_2xx_and_json_code_200() {
        for (status, body, accepted) in [
            ("200 OK", br#"{"code":200}"#.as_slice(), true),
            ("201 Created", br#"{"code":200,"message":"success"}"#.as_slice(), true),
            ("200 OK", br#"{"code":400,"message":"PRIVATE_DEVICE_KEY"}"#.as_slice(), false),
            ("200 OK", br#"{"code":"200"}"#.as_slice(), false),
            ("200 OK", br#"{"code":null}"#.as_slice(), false),
            ("200 OK", b"{}".as_slice(), false),
            ("200 OK", b"not json PRIVATE_DEVICE_KEY".as_slice(), false),
            ("204 No Content", b"".as_slice(), false),
            ("400 Bad Request", br#"{"code":200}"#.as_slice(), false),
            ("302 Found", br#"{"code":200}"#.as_slice(), false),
        ] {
            let (result, request) = mock_bark(http_reply(status, body)).await;
            assert_eq!(result.is_ok(), accepted, "Unexpected acceptance for {status}");
            if let Err(error) = result {
                assert_eq!(error, "Provider rejected the request");
                assert!(!failure_status(&error).contains("PRIVATE_DEVICE_KEY"));
            }
            let end = request.windows(4).position(|bytes| bytes == b"\r\n\r\n").unwrap();
            let headers = String::from_utf8_lossy(&request[..end]);
            assert!(headers.starts_with("POST /base/push HTTP/1.1\r\n"));
            assert!(!headers.contains("PRIVATE_DEVICE_KEY"));
            assert_eq!(serde_json::from_slice::<serde_json::Value>(&request[end + 4..]).unwrap(),
                json!({"device_key": "PRIVATE_DEVICE_KEY", "title": "Title", "body": "Body"}));
        }
    }

    #[tokio::test]
    async fn bark_sender_bounds_fixed_and_chunked_bodies_and_rejects_truncation() {
        let mut boundary = br#"{"code":200}"#.to_vec();
        boundary.resize(MAX_RESPONSE_BYTES, b' ');
        assert!(mock_bark(http_reply("200 OK", &boundary)).await.0.is_ok());
        boundary.push(b' ');
        let fixed = http_reply("200 OK", &boundary);
        let mut chunked = format!("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n", boundary.len()).into_bytes();
        chunked.extend_from_slice(&boundary);
        chunked.extend_from_slice(b"\r\n0\r\n\r\n");
        let truncated = b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{\"code\":200}".to_vec();
        for reply in [fixed, chunked, truncated] {
            let error = mock_bark(reply).await.0.unwrap_err();
            assert_eq!(error, "Invalid provider response");
            assert_eq!(failure_status(&error), "failed:api");
        }
    }

    #[test]
    fn schedule_validation_checks_lead_and_allows_past_recurring_seeds() {
        assert!(validate_schedule(1000, Repeat::None, 60, 1001).is_err());
        assert!(validate_schedule(1000, Repeat::Daily, 60, 1001).is_ok());
        assert!(validate_schedule(-2_208_988_800, Repeat::Yearly, 60, 1_790_000_000).is_ok());
        for lead in [0, 60, 300, 900, 86400] {
            assert!(validate_schedule(2000, Repeat::None, lead, 1000).is_ok());
        }
        assert!(validate_schedule(2000, Repeat::None, 30, 1000).is_err());
    }

    fn temp_store() -> (Store, PathBuf) {
        // Parallel macOS tests can observe the same wall-clock timestamp.
        let dir = std::env::temp_dir().join(format!("countdown-test-{}", uuid::Uuid::new_v4()));
        (Store::open(dir.clone()), dir)
    }

    #[test]
    fn claims_are_persisted_once_and_late_results_are_guarded() {
        let (store, dir) = temp_store();
        store
            .transaction(|data| {
                data.countdowns.push(CountdownRecord {
                    id: "a".into(),
                    title: "A".into(),
                    target_at: 1060,
                    language: "en".into(),
                    reminded_at: None,
                    delivery_results: Vec::new(),
                    generation: 1,
                    lead_seconds: 60, repeat: Repeat::None, missed_policy: MissedPolicy::Silent,
                    missed: false, last_processed_at: None, scheduled_from: 0,
                });
                Ok(())
            })
            .unwrap();

        let claimed = claim_due(&store, 1000).unwrap();
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].reminded_at, Some(1000));
        assert_eq!(claimed[0].delivery_results[0].status, "pending");
        assert!(claim_is_current(&store, &claimed[0]));
        assert!(claim_due(&store, 1001).unwrap().is_empty());
        assert!(record_result(
            &store,
            "a",
            claimed[0].generation,
            1000,
            DeliveryResult {
                channel: "system".into(),
                status: "sent".into()
            }
        )
        .unwrap());
        assert!(!record_result(
            &store,
            "deleted",
            claimed[0].generation,
            1000,
            DeliveryResult {
                channel: "system".into(),
                status: "sent".into()
            }
        )
        .unwrap());

        store
            .transaction(|data| {
                let event = &mut data.countdowns[0];
                event.generation += 1;
                event.reminded_at = Some(2000);
                Ok(())
            })
            .unwrap();
        assert!(!claim_is_current(&store, &claimed[0]));
        assert!(!record_result(
            &store,
            "a",
            claimed[0].generation,
            1000,
            DeliveryResult {
                channel: "system".into(),
                status: "sent".into()
            }
        )
        .unwrap());
        assert!(record_result(
            &store,
            "a",
            claimed[0].generation + 1,
            2000,
            DeliveryResult {
                channel: "bark".into(),
                status: "sent".into()
            }
        )
        .unwrap());
        let current = store.data.lock().unwrap().countdowns[0].clone();
        assert!(claim_is_current(&store, &current));
        store
            .transaction(|data| {
                data.countdowns.clear();
                Ok(())
            })
            .unwrap();
        assert!(!claim_is_current(&store, &current));
        assert!(!record_result(
            &store,
            "a",
            claimed[0].generation + 1,
            2000,
            DeliveryResult {
                channel: "bark".into(),
                status: "sent".into()
            }
        )
        .unwrap());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn claimed_reminder_survives_restart_without_redelivery() {
        let (store, dir) = temp_store();
        store
            .transaction(|data| {
                data.countdowns.push(CountdownRecord {
                    id: "restart".into(),
                    title: "Restart".into(),
                    target_at: 1060,
                    language: "zh".into(),
                    reminded_at: None,
                    delivery_results: Vec::new(),
                    generation: 0,
                    lead_seconds: 60, repeat: Repeat::None, missed_policy: MissedPolicy::Silent,
                    missed: false, last_processed_at: None, scheduled_from: 0,
                });
                Ok(())
            })
            .unwrap();
        claim_due(&store, 1000).unwrap();
        drop(store);
        let reopened = Store::open(dir.clone());
        assert!(reconcile_interrupted(&reopened).unwrap());
        assert_eq!(
            reopened.data.lock().unwrap().countdowns[0].delivery_results[0].status,
            "failed:interrupted"
        );
        assert!(claim_due(&reopened, 1001).unwrap().is_empty());
        assert_eq!(
            reopened.data.lock().unwrap().countdowns[0].reminded_at,
            Some(1000)
        );
        drop(reopened);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn interrupted_reconciliation_does_not_persist_when_idle() {
        let (store, dir) = temp_store();
        assert!(!reconcile_interrupted(&store).unwrap());
        assert!(claim_due(&store, 1000).unwrap().is_empty());
        assert!(!dir.join("calendar-data.json").exists());
        store.transaction(|data| {
            data.countdowns.push(CountdownRecord {
                id: "pending".into(), title: "Pending".into(), target_at: 1060, language: "en".into(),
                reminded_at: Some(1000), generation: 0,
                lead_seconds: 60, repeat: Repeat::None, missed_policy: MissedPolicy::Silent,
                missed: false, last_processed_at: None, scheduled_from: 0,
                delivery_results: vec![DeliveryResult { channel: "system".into(), status: "pending".into() }],
            });
            Ok(())
        }).unwrap();
        assert!(reconcile_interrupted(&store).unwrap());
        assert_eq!(store.data.lock().unwrap().countdowns[0].delivery_results[0].status, "failed:interrupted");
        assert!(!reconcile_interrupted(&store).unwrap());
        assert!(claim_due(&store, 1001).unwrap().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn add_event(store: &Store, target: i64, lead: i64, repeat: Repeat, policy: MissedPolicy, now: i64) -> String {
        save_event(store, None, "Event".into(), target, "en".into(), lead, repeat, policy, now).unwrap();
        store.data.lock().unwrap().countdowns.last().unwrap().id.clone()
    }

    #[tokio::test]
    async fn scheduler_wait_remembers_changes_even_between_scan_and_wait() {
        let signal = ScheduleSignal::default();
        let limit = Duration::from_secs(1);
        signal.events_changed();
        signal.events_changed();
        assert!(tokio::time::timeout(limit, signal.wait(None)).await.unwrap());
        // Multiple edits share one permit. The next wait reaches its timer.
        assert!(!signal.wait(Some(Duration::from_millis(1))).await);
        let wait = signal.wait(Some(Duration::from_secs(3600)));
        tokio::pin!(wait);
        tokio::select! {
            biased;
            _ = &mut wait => panic!("unexpected scheduler wake"),
            _ = std::future::ready(()) => {}
        }
        #[cfg(target_os = "macos")]
        signal.clock_changed();
        #[cfg(not(target_os = "macos"))]
        signal.events_changed();
        assert!(tokio::time::timeout(limit, wait).await.unwrap());
    }

    #[test]
    fn empty_and_finished_queues_park_until_edited() {
        let (store, dir) = temp_store();
        let mut scheduler = Scheduler::default();
        let initial = scheduler.tick(&store, 1000).unwrap();
        assert_eq!(initial.next_due, None);
        assert_eq!(scheduler.plan_wait(initial.next_due, Duration::from_secs(1000), Duration::from_secs(30)), None);
        let id = add_event(&store, 5000, 60, Repeat::None, MissedPolicy::Silent, 1100);
        scheduler.invalidate();
        assert_eq!(scheduler.tick(&store, 1100).unwrap().next_due, Some(4940));
        add_event(&store, 4000, 0, Repeat::None, MissedPolicy::Silent, 1200);
        scheduler.invalidate();
        assert_eq!(scheduler.tick(&store, 1200).unwrap().next_due, Some(4000));
        save_event(&store, Some(id.clone()), "Earlier".into(), 3000, "en".into(),
            300, Repeat::None, MissedPolicy::Silent, 1300).unwrap();
        scheduler.invalidate();
        assert_eq!(scheduler.tick(&store, 1300).unwrap().next_due, Some(2700));
        store.transaction(|data| {
            data.countdowns.retain(|event| event.id != id);
            Ok(())
        }).unwrap();
        scheduler.invalidate();
        assert_eq!(scheduler.tick(&store, 1400).unwrap().next_due, Some(4000));
        let finished = scheduler.tick(&store, 4000).unwrap();
        assert_eq!(finished.events.len(), 1);
        assert_eq!(finished.next_due, None);
        assert_eq!(scheduler.tick(&store, 4001).unwrap().next_due, None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn planned_long_wait_accounts_for_fractional_time_jitter_and_recurrence() {
        let (store, dir) = temp_store();
        let seed = Local.with_ymd_and_hms(2026, 12, 1, 12, 0, 0).single().unwrap().timestamp();
        let due = seed - 60;
        add_event(&store, seed, 60, Repeat::Daily, MissedPolicy::Silent, seed - 3600);
        let mut scheduler = Scheduler::default();
        let initial = scheduler.tick(&store, due - 1800).unwrap();
        let clock = Duration::from_secs((due - 1800) as u64) + Duration::from_millis(250);
        assert_eq!(scheduler.plan_wait(initial.next_due, clock, Duration::from_secs(86400)),
            Some(Duration::from_millis(1_799_750)));
        // A coalesced day-change or wake notification need not imply a missed event.
        scheduler.invalidate();
        let batch = scheduler.tick(&store, due + 1).unwrap();
        assert_eq!(batch.events.len(), 1);
        assert!(!batch.events[0].missed);
        let next = next_occurrence(seed, Repeat::Daily, seed + 1).unwrap();
        assert_eq!(batch.next_due, Some(next - 60));
        let cap = Duration::from_secs(30);
        assert_eq!(scheduler.plan_wait(batch.next_due, Duration::from_secs((due + 1) as u64), cap), Some(cap));
        assert_eq!(scheduler.tick(&store, due + 31).unwrap().next_due, batch.next_due);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn late_wake_applies_missed_policy_and_rearms_even_after_silent_claim() {
        let (store, dir) = temp_store();
        let seed = Local.with_ymd_and_hms(2026, 12, 1, 12, 0, 0).single().unwrap().timestamp();
        for policy in [MissedPolicy::Silent, MissedPolicy::Once] {
            add_event(&store, seed, 0, Repeat::Daily, policy, seed - 3600);
        }
        let mut scheduler = Scheduler::default();
        let initial = scheduler.tick(&store, seed - 3600).unwrap();
        scheduler.plan_wait(initial.next_due, Duration::from_secs((seed - 3600) as u64), Duration::from_secs(86400));
        scheduler.invalidate();
        let wake = seed + 3 * 86400 + 120;
        let batch = scheduler.tick(&store, wake).unwrap();
        assert_eq!(batch.events.len(), 1);
        assert!(store.data.lock().unwrap().countdowns.iter().all(|event| event.missed));
        assert_eq!(batch.next_due, next_occurrence(seed, Repeat::Daily, wake));
        assert!(!scheduler.tick(&store, wake + 1).unwrap().changed);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn clock_change_rechecks_a_cached_deadline_before_its_old_timer() {
        let (store, dir) = temp_store();
        let id = add_event(&store, 1060, 60, Repeat::Daily, MissedPolicy::Silent, 900);
        let mut scheduler = Scheduler::default();
        let initial = scheduler.tick(&store, 990).unwrap();
        assert_eq!(initial.next_due, Some(1000));
        // Simulate an old timezone that placed the same occurrence one hour later.
        scheduler.cache.get_mut(&id).unwrap().2 = Some(4660);
        scheduler.plan_wait(Some(4600), Duration::from_secs(990), Duration::from_secs(86400));
        scheduler.invalidate();
        let batch = scheduler.tick(&store, 1020).unwrap();
        assert!(batch.changed);
        assert!(batch.events.is_empty());
        assert!(store.data.lock().unwrap().countdowns[0].missed);
        assert_eq!(batch.next_due, next_occurrence(1060, Repeat::Daily, 1061).map(|at| at - 60));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn migration_defaults_old_reminded_events_and_round_trips_new_fields() {
        let old: CountdownRecord = serde_json::from_str(r#"{"id":"old","title":"Old","target_at":1060,"language":"en","reminded_at":1000}"#).unwrap();
        assert_eq!(old.lead_seconds, 60);
        assert_eq!(old.repeat, Repeat::None);
        assert_eq!(old.missed_policy, MissedPolicy::Silent);
        assert!(!old.missed);
        assert_eq!(processed_at(&old), Some(1060));
        let (store, dir) = temp_store();
        store.transaction(|data| { data.countdowns.push(old); Ok(()) }).unwrap();
        assert!(!Scheduler::default().tick(&store, 1040).unwrap().changed);
        add_event(&store, 2000, 300, Repeat::Weekly, MissedPolicy::Once, 1500);
        drop(store);
        let reopened = Store::open(dir.clone());
        let event = reopened.data.lock().unwrap().countdowns[1].clone();
        assert_eq!(event.lead_seconds, 300);
        assert_eq!(event.repeat, Repeat::Weekly);
        assert_eq!(event.missed_policy, MissedPolicy::Once);
        assert_eq!(event.scheduled_from, 1500);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn immediate_lead_and_exact_zero_lead_claim_once_without_idle_writes() {
        let (store, dir) = temp_store();
        add_event(&store, 1060, 60, Repeat::None, MissedPolicy::Silent, 1030);
        let mut scheduler = Scheduler::default();
        let batch = scheduler.tick(&store, 1031).unwrap();
        assert_eq!(batch.events.len(), 1);
        assert!(!batch.events[0].missed);
        add_event(&store, 1100, 0, Repeat::None, MissedPolicy::Silent, 1032);
        assert!(!scheduler.tick(&store, 1099).unwrap().changed);
        let batch = scheduler.tick(&store, 1100).unwrap();
        assert_eq!(batch.events.len(), 1);
        assert!(!batch.events[0].missed);
        let before = std::fs::read(dir.join("calendar-data.json")).unwrap();
        for now in 1100..1120 { assert!(!scheduler.tick(&store, now).unwrap().changed); }
        assert_eq!(before, std::fs::read(dir.join("calendar-data.json")).unwrap());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn sleep_crossing_reminder_before_target_obeys_each_missed_policy() {
        for policy in [MissedPolicy::Silent, MissedPolicy::Once] {
            let (store, dir) = temp_store();
            add_event(&store, 1060, 60, Repeat::None, policy, 900);
            let mut scheduler = Scheduler::default();
            assert!(!scheduler.tick(&store, 999).unwrap().changed);
            let batch = scheduler.tick(&store, 1020).unwrap();
            assert!(batch.changed);
            assert_eq!(batch.events.len(), usize::from(policy == MissedPolicy::Once));
            let event = store.data.lock().unwrap().countdowns[0].clone();
            assert!(event.missed);
            assert_eq!(event.last_processed_at, Some(1060));
            assert!(!scheduler.tick(&store, 1061).unwrap().changed);
            drop(store);
            let reopened = Store::open(dir.clone());
            reconcile_interrupted(&reopened).unwrap();
            assert!(!Scheduler::default().tick(&reopened, 1040).unwrap().changed);
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn active_polling_jitter_is_on_time_but_sleep_and_restart_are_missed() {
        for lead in [0, 60] {
            let (store, dir) = temp_store();
            add_event(&store, 1060, lead, Repeat::None, MissedPolicy::Silent, 900);
            let mut scheduler = Scheduler::default();
            let due = 1060 - lead;
            assert!(!scheduler.tick(&store, due - 1).unwrap().changed);
            let batch = scheduler.tick(&store, due + 1).unwrap();
            assert_eq!(batch.events.len(), 1);
            assert!(!batch.events[0].missed);
            assert!(!scheduler.tick(&store, due + 2).unwrap().changed);
            std::fs::remove_dir_all(dir).unwrap();

            for restart in [false, true] {
                let (store, dir) = temp_store();
                add_event(&store, 1060, lead, Repeat::None, MissedPolicy::Silent, 900);
                let mut scheduler = Scheduler::default();
                if !restart { assert!(!scheduler.tick(&store, due - 10).unwrap().changed); }
                let batch = scheduler.tick(&store, due + 1).unwrap();
                assert!(batch.changed);
                assert!(batch.events.is_empty());
                assert!(store.data.lock().unwrap().countdowns[0].missed);
                std::fs::remove_dir_all(dir).unwrap();
            }
        }
    }

    #[test]
    fn overlapping_leads_claim_imminent_first_and_do_not_skip_during_active_polling() {
        let (store, dir) = temp_store();
        let seed = Local.with_ymd_and_hms(2026, 12, 1, 12, 0, 0).single().unwrap().timestamp();
        let tomorrow = next_occurrence(seed, Repeat::Daily, seed + 1).unwrap();
        let later = next_occurrence(seed, Repeat::Daily, tomorrow + 1).unwrap();
        add_event(&store, seed, 86400, Repeat::Daily, MissedPolicy::Once, tomorrow - 30);
        let mut scheduler = Scheduler::default();
        let initial = scheduler.tick(&store, tomorrow - 29).unwrap();
        assert_eq!(initial.events.len(), 1);
        assert_eq!(initial.events[0].last_processed_at, Some(tomorrow));
        assert!(!initial.events[0].missed);
        assert!(!scheduler.tick(&store, tomorrow - 1).unwrap().changed);
        let next = scheduler.tick(&store, tomorrow + 1).unwrap();
        assert_eq!(next.events.len(), 1);
        assert_eq!(next.events[0].last_processed_at, Some(later));
        assert!(!next.events[0].missed);
        std::fs::remove_dir_all(dir).unwrap();

        let (store, dir) = temp_store();
        add_event(&store, seed, 86400, Repeat::Daily, MissedPolicy::Once, seed - 3600);
        let mut scheduler = Scheduler::default();
        let initial = scheduler.tick(&store, seed).unwrap();
        assert_eq!(initial.events[0].last_processed_at, Some(seed));
        assert_eq!(scheduler.plan_wait(initial.next_due, Duration::from_secs(seed as u64), Duration::from_secs(86400)),
            Some(Duration::from_millis(500)));
        let next = scheduler.tick(&store, seed + 1).unwrap();
        assert_eq!(next.events[0].last_processed_at, Some(tomorrow));
        assert!(!next.events[0].missed);
        let wake = later + 10;
        let catch_up = scheduler.tick(&store, wake).unwrap();
        assert_eq!(catch_up.events.len(), 1);
        assert_eq!(catch_up.events[0].last_processed_at,
            previous_occurrence(seed, Repeat::Daily, wake + 86400));
        assert!(catch_up.events[0].missed);
        assert!(!scheduler.tick(&store, wake + 1).unwrap().changed);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn recurrence_cache_is_bounded_and_invalidated_after_clock_jumps() {
        let (store, dir) = temp_store();
        let id = add_event(&store, 2000, 0, Repeat::Daily, MissedPolicy::Silent, 900);
        let mut scheduler = Scheduler::default();
        assert!(!scheduler.tick(&store, 1000).unwrap().changed);
        // A changed timezone can make a previously cached occurrence stale in either
        // direction; inject that stale value without changing this process's timezone.
        scheduler.cache.get_mut(&id).unwrap().2 = Some(5000);
        for now in 1001..1060 { assert!(!scheduler.tick(&store, now).unwrap().changed); }
        assert_eq!(scheduler.cache[&id].2, Some(5000));
        assert!(!scheduler.tick(&store, 1060).unwrap().changed);
        assert_eq!(scheduler.cache[&id].2, Some(2000));
        scheduler.cache.get_mut(&id).unwrap().2 = Some(5000);
        assert!(!scheduler.tick(&store, 1059).unwrap().changed);
        assert_eq!(scheduler.cache[&id].2, Some(2000));
        scheduler.cache.get_mut(&id).unwrap().2 = Some(5000);
        assert!(!scheduler.tick(&store, 1100).unwrap().changed);
        assert_eq!(scheduler.cache[&id].2, Some(2000));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn reminder_body_uses_neutral_wording_for_elapsed_occurrences() {
        let display = Local.timestamp_opt(1000, 0).single().unwrap().format("%Y-%m-%d %H:%M").to_string();
        assert_eq!(format_reminder_body("en", 1000), format!("Event time: {display}"));
        assert_eq!(format_reminder_body("zh", 1000), format!("事件时间：{display}"));
    }

    #[test]
    fn repeats_skip_sleep_backlog_preserve_seed_and_dedup_on_restart() {
        let (store, dir) = temp_store();
        let seed = Local.with_ymd_and_hms(2026, 12, 1, 12, 0, 0).single().unwrap().timestamp();
        add_event(&store, seed, 60, Repeat::Daily, MissedPolicy::Once, seed - 3600);
        let wake = Local.with_ymd_and_hms(2026, 12, 5, 12, 5, 0).single().unwrap().timestamp();
        let batch = Scheduler::default().tick(&store, wake).unwrap();
        assert_eq!(batch.events.len(), 1);
        assert!(batch.events[0].missed);
        assert_eq!(batch.events[0].target_at, seed);
        assert_eq!(batch.events[0].last_processed_at, Some(wake - 300));
        let claimed = batch.events[0].clone();
        drop(store);
        let reopened = Store::open(dir.clone());
        assert!(reconcile_interrupted(&reopened).unwrap());
        assert!(!Scheduler::default().tick(&reopened, wake + 1).unwrap().changed);
        let next = next_occurrence(seed, Repeat::Daily, wake).unwrap();
        let later = Scheduler::default().tick(&reopened, next - 60).unwrap();
        assert_eq!(later.events.len(), 1);
        assert!(!later.events[0].missed);
        assert!(!claim_is_current(&reopened, &claimed));
        assert!(!record_result(&reopened, &claimed.id, claimed.generation, claimed.reminded_at.unwrap(),
            DeliveryResult { channel: "system".into(), status: "sent".into() }).unwrap());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rescheduling_clears_history_but_title_edit_preserves_processed_occurrence() {
        let (store, dir) = temp_store();
        let id = add_event(&store, 1060, 60, Repeat::None, MissedPolicy::Once, 900);
        let mut scheduler = Scheduler::default();
        let old = scheduler.tick(&store, 1000).unwrap().events.remove(0);
        save_event(&store, Some(id.clone()), "Renamed".into(), 1060, "en".into(), 60, Repeat::None, MissedPolicy::Once, 1001).unwrap();
        assert!(!claim_is_current(&store, &old));
        assert_eq!(store.data.lock().unwrap().countdowns[0].delivery_results[0].status, "failed:interrupted");
        assert!(!scheduler.tick(&store, 1001).unwrap().changed);
        save_event(&store, Some(id), "Renamed".into(), 2000, "en".into(), 0, Repeat::None, MissedPolicy::Once, 1002).unwrap();
        let event = store.data.lock().unwrap().countdowns[0].clone();
        assert!(event.reminded_at.is_none());
        assert!(event.last_processed_at.is_none());
        assert!(!event.missed);
        assert!(event.delivery_results.is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn creating_from_past_seed_skips_history_and_noop_save_does_not_write() {
        let (store, dir) = temp_store();
        let seed = Local.with_ymd_and_hms(2026, 12, 1, 12, 0, 0).single().unwrap().timestamp();
        let now = Local.with_ymd_and_hms(2026, 12, 5, 11, 59, 30).single().unwrap().timestamp();
        let id = add_event(&store, seed, 60, Repeat::Daily, MissedPolicy::Once, now);
        let before = std::fs::read(dir.join("calendar-data.json")).unwrap();
        assert!(!save_event(&store, Some(id), "Event".into(), seed, "en".into(), 60,
            Repeat::Daily, MissedPolicy::Once, now).unwrap());
        assert_eq!(before, std::fs::read(dir.join("calendar-data.json")).unwrap());
        let batch = Scheduler::default().tick(&store, now).unwrap();
        assert_eq!(batch.events.len(), 1);
        assert!(!batch.events[0].missed);
        assert_eq!(batch.events[0].last_processed_at, Some(now + 30));
        assert_eq!(batch.events[0].target_at, seed);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_claim_persistence_keeps_occurrence_unprocessed_and_retries() {
        let (store, dir) = temp_store();
        add_event(&store, 1060, 60, Repeat::None, MissedPolicy::Silent, 900);
        let main = dir.join("calendar-data.json");
        std::fs::remove_file(&main).unwrap();
        std::fs::create_dir(&main).unwrap();
        let mut scheduler = Scheduler::default();
        let initial = scheduler.tick(&store, 900).unwrap();
        scheduler.plan_wait(initial.next_due, Duration::from_secs(900), Duration::from_secs(86400));
        assert!(scheduler.tick(&store, 1000).is_err());
        assert!(store.data.lock().unwrap().countdowns[0].last_processed_at.is_none());
        std::fs::remove_dir(&main).unwrap();
        assert_eq!(scheduler.tick(&store, 1001).unwrap().events.len(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn cleanup_removes_only_expired_terminal_records() {
        let (store, dir) = temp_store();
        add_event(&store, 1000, 60, Repeat::None, MissedPolicy::Silent, 900);
        add_event(&store, 1000, 60, Repeat::Daily, MissedPolicy::Silent, 900);
        add_event(&store, 2000, 60, Repeat::None, MissedPolicy::Silent, 900);
        assert_eq!(clear_expired(&store, 1001).unwrap(), 1);
        assert_eq!(store.data.lock().unwrap().countdowns.len(), 2);
        assert_eq!(clear_expired(&store, 1001).unwrap(), 0);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn calendar_expands_repeats_inclusive_local_dates_and_next_ignores_range() {
        let (store, dir) = temp_store();
        let at = |day, h, m, s| Local.with_ymd_and_hms(2026, 12, day, h, m, s).single().unwrap().timestamp();
        add_event(&store, at(1, 0, 0, 0), 60, Repeat::Daily, MissedPolicy::Silent, at(1, 0, 0, 0) - 1);
        add_event(&store, at(3, 23, 59, 59), 0, Repeat::None, MissedPolicy::Silent, at(1, 0, 0, 0));
        let data = store.data.lock().unwrap();
        let result = calendar(&data.countdowns, "2026-12-02", "2026-12-03", at(5, 0, 0, 0)).unwrap();
        assert_eq!(result.occurrences.iter().map(|item| item.target_at).collect::<Vec<_>>(),
            vec![at(2, 0, 0, 0), at(3, 0, 0, 0), at(3, 23, 59, 59)]);
        assert_eq!(result.next.unwrap().target_at, at(5, 0, 0, 0));
        assert!(calendar(&data.countdowns, "2026-12-1", "2026-12-03", 0).is_err());
        assert!(calendar(&data.countdowns, "2026-12-03", "2026-12-02", 0).is_err());
        assert!(calendar(&data.countdowns, "2026-12-01", "2027-02-01", 0).is_err());
        assert!(calendar(&[], "2026-12-01", "2027-01-31", 0).is_ok());
        assert!(calendar(&[], "2026-12-01", "2026-12-01", 0).unwrap().next.is_none());
        drop(data);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn response_success_requires_http_ok_and_provider_success_shape() {
        assert!(provider_success(
            reqwest::StatusCode::OK,
            "serverchan",
            br#"{"code":0,"message":"SUCCESS"}"#
        ));
        assert!(provider_success(
            reqwest::StatusCode::OK,
            "serverchan",
            b"not json"
        ));
        assert!(provider_success(
            reqwest::StatusCode::NO_CONTENT,
            "serverchan",
            b""
        ));
        assert!(!provider_success(
            reqwest::StatusCode::BAD_REQUEST,
            "serverchan",
            b"{}"
        ));
        assert!(provider_success(
            reqwest::StatusCode::OK,
            "bark",
            br#"{"code":200}"#
        ));
        assert!(!provider_success(
            reqwest::StatusCode::OK,
            "bark",
            br#"{"code":0}"#
        ));
    }

    #[test]
    fn provider_urls_reject_non_https_and_never_follow_key_redirects() {
        assert_eq!(
            bark_url("https://bark.example/base/").unwrap().as_str(),
            "https://bark.example/base/push"
        );
        assert!(parse_bark_server("http://bark.example").is_err());
        assert_eq!(
            serverchan_url("sctp123tAbCd").unwrap().as_str(),
            "https://123.push.ft07.com/send/sctp123tAbCd.send"
        );
        assert!(serverchan_url("SCT123tbad").is_err());
    }

    #[test]
    fn response_parsing_requires_documented_success_fields() {
        assert!(bark_success(br#"{"code":200}"#));
        assert!(!bark_success(br#"{"code":400}"#));
        assert!(provider_success(
            reqwest::StatusCode::OK,
            "serverchan",
            br#"{"code":0}"#
        ));
        assert!(provider_success(
            reqwest::StatusCode::OK,
            "serverchan",
            br#"{"code":1}"#
        ));
        assert!(!provider_success(
            reqwest::StatusCode::BAD_REQUEST,
            "serverchan",
            br#"{"code":0}"#
        ));
    }

    #[test]
    fn validation_and_result_statuses_do_not_contain_secrets() {
        assert!(validate_title(" ").is_err());
        assert!(validate_title(&"x".repeat(101)).is_err());
        assert!(validate_title(&"x".repeat(100)).is_ok());
        assert!(validate_target(10, 10).is_err());
        assert!(validate_target(i64::MAX, 10).is_err());
        assert!(validate_target(253_402_300_799, 10).is_ok());
        let url = serverchan_url("sctp123tSECRET").unwrap();
        assert!(url.as_str().contains("SECRET"));
        let result = DeliveryResult {
            channel: "serverchan".into(),
            status: "failed:Provider rejected the request".into(),
        };
        assert!(!result.status.contains("SECRET"));
    }

    #[test]
    fn disabled_network_and_delivery_failures_map_to_frontend_status_codes() {
        assert_eq!(
            failure_status("Network access is disabled"),
            "network_disabled"
        );
        assert_eq!(
            failure_status("System notification permission denied"),
            "failed:permission_denied"
        );
        assert_eq!(
            failure_status("Credential store unavailable"),
            "failed:credentials"
        );
        assert_eq!(failure_status("failed:timeout"), "failed:timeout");
        assert_eq!(failure_status("failed:http"), "failed:api");
        assert_eq!(failure_status("failed:network"), "failed:network");
    }

    #[test]
    fn old_countdown_fields_default_and_default_config_is_https() {
        let old: StoreData = serde_json::from_str(r#"{"world_clocks":[]}"#).unwrap();
        assert!(old.countdowns.is_empty());
        assert!(!old.notification_config.bark_enabled);
        assert!(!old.notification_config.serverchan_enabled);
        assert_eq!(old.notification_config.bark_server, "https://api.day.app");
        let serialized = serde_json::to_string(&old).unwrap();
        assert!(!serialized.contains("bark_key"));
        assert!(!serialized.contains("serverchan_key"));
        assert!(!serialized.contains("sendkey"));
    }
}
