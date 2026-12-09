use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

use crate::domain::markets::{instrument, MarketInstrument, MarketItem, MarketSnapshot};
use crate::state::AppState;

pub const MAX_WATCHLIST: usize = 30;
const TTL: i64 = 30;

#[derive(Default)]
pub struct MarketRuntime {
    // Lock order: cache -> store. Preference commits use the same order.
    pub cache: Mutex<MarketCache>,
    pub cancel: tokio::sync::Notify,
    // Serializes refreshes; waiting callers reuse the first caller's fresh cache.
    refresh: tokio::sync::Mutex<()>,
}

#[derive(Default)]
pub struct MarketCache {
    pub generation: u64,
    entries: HashMap<String, Entry>,
}

struct Entry {
    item: MarketItem,
    failures: u32,
    retry_at: i64,
}

impl MarketCache {
    pub fn invalidate(&mut self) {
        self.generation = self.generation.wrapping_add(1);
    }

    fn prune(&mut self, list: &[MarketInstrument]) {
        self.entries
            .retain(|id, _| list.iter().any(|item| item.id == *id));
    }

    fn due(&self, list: &[MarketInstrument], now: i64) -> Vec<MarketInstrument> {
        list.iter()
            .filter(|item| {
                self.entries
                    .get(&item.id)
                    .is_none_or(|entry| now >= entry.retry_at)
            })
            .cloned()
            .collect()
    }

    fn merge(
        &mut self,
        requested: &[MarketInstrument],
        mut results: HashMap<String, MarketItem>,
        now: i64,
    ) {
        for instrument in requested {
            if let Some(item) = results.remove(&instrument.id) {
                self.entries.insert(
                    instrument.id.clone(),
                    Entry {
                        item,
                        failures: 0,
                        retry_at: now + TTL,
                    },
                );
            } else {
                let entry = self
                    .entries
                    .entry(instrument.id.clone())
                    .or_insert_with(|| Entry {
                        item: MarketItem {
                            instrument: instrument.clone(),
                            quote: None,
                            stale: true,
                            error: None,
                        },
                        failures: 0,
                        retry_at: 0,
                    });
                entry.failures = entry.failures.saturating_add(1);
                entry.retry_at = now + (TTL * 2_i64.pow(entry.failures.min(6) - 1)).min(600);
                entry.item.stale = true;
                entry.item.error = Some("unavailable".into());
            }
        }
    }

    fn snapshot(&self, list: Vec<MarketInstrument>, network_enabled: bool) -> MarketSnapshot {
        MarketSnapshot {
            items: list
                .into_iter()
                .map(|instrument| {
                    let mut item = self
                        .entries
                        .get(&instrument.id)
                        .map(|entry| entry.item.clone())
                        .unwrap_or(MarketItem {
                            instrument,
                            quote: None,
                            stale: false,
                            error: None,
                        });
                    if !network_enabled {
                        item.stale = true;
                        item.error = Some("network_disabled".into());
                    }
                    item
                })
                .collect(),
            network_enabled,
        }
    }
}

pub fn watchlist(state: &AppState) -> Result<Vec<MarketInstrument>, String> {
    let data = state.store.data.lock().map_err(|_| "storage_error")?;
    let mut seen = HashSet::new();
    // Defend against hand-edited/old stores before constructing any provider URL.
    Ok(data
        .market_watchlist
        .iter()
        .filter(|id| seen.insert((*id).clone()))
        .filter_map(|id| instrument(id).ok())
        .take(MAX_WATCHLIST)
        .collect())
}

pub fn add(state: &AppState, id: String) -> Result<Vec<MarketInstrument>, String> {
    instrument(&id)?;
    let mut cache = state.markets.cache.lock().map_err(|_| "storage_error")?;
    let list = state.store.transaction(|data| {
        if !data.market_watchlist.contains(&id) {
            if data.market_watchlist.len() >= MAX_WATCHLIST {
                return Err("watchlist_full".into());
            }
            data.market_watchlist.push(id);
        }
        Ok(())
    });
    list.map_err(|error| {
        if error == "watchlist_full" {
            error
        } else {
            "storage_error".into()
        }
    })?;
    let list = watchlist(state)?;
    cache.prune(&list);
    Ok(list)
}

pub fn remove(state: &AppState, id: String) -> Result<Vec<MarketInstrument>, String> {
    instrument(&id)?;
    let mut cache = state.markets.cache.lock().map_err(|_| "storage_error")?;
    state
        .store
        .transaction(|data| {
            data.market_watchlist.retain(|value| value != &id);
            Ok(())
        })
        .map_err(|_| "storage_error")?;
    let list = watchlist(state)?;
    cache.prune(&list);
    Ok(list)
}

pub async fn quotes(state: &AppState) -> Result<MarketSnapshot, String> {
    let _refresh = state.markets.refresh.lock().await;
    // Register before checking the generation/flag so disabling cannot lose a wakeup.
    let cancelled = state.markets.cancel.notified();
    tokio::pin!(cancelled);
    cancelled.as_mut().enable();
    let (generation, requested) = {
        let mut cache = state.markets.cache.lock().map_err(|_| "storage_error")?;
        let list = watchlist(state)?;
        cache.prune(&list);
        if !state.network_enabled() {
            return Ok(cache.snapshot(list, false));
        }
        let due = cache.due(&list, chrono::Utc::now().timestamp());
        if due.is_empty() {
            return Ok(cache.snapshot(list, true));
        }
        (cache.generation, due)
    };
    let results = tokio::select! {
        biased;
        _ = &mut cancelled => None,
        results = crate::providers::markets::fetch(&state.http, requested.clone()) => Some(results),
    };
    let mut cache = state.markets.cache.lock().map_err(|_| "storage_error")?;
    let list = watchlist(state)?;
    let enabled = state.network_enabled();
    if enabled && cache.generation == generation {
        if let Some(results) = results {
            cache.merge(&requested, results, chrono::Utc::now().timestamp());
        }
    }
    cache.prune(&list);
    Ok(cache.snapshot(list, enabled))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::markets::MarketQuote;

    fn state() -> AppState {
        AppState::new(
            std::env::temp_dir().join(format!("calendar-markets-{}", uuid::Uuid::new_v4())),
        )
    }

    fn success(id: &str, price: f64) -> MarketItem {
        MarketItem {
            instrument: instrument(id).unwrap(),
            quote: Some(MarketQuote {
                price,
                change: None,
                change_percent: None,
                as_of: 100,
                received_at: 100,
            }),
            stale: false,
            error: None,
        }
    }

    #[test]
    fn ttl_partial_failure_backoff_and_pruning() {
        let list = vec![instrument("usAAPL").unwrap(), instrument("usMSFT").unwrap()];
        let mut cache = MarketCache::default();
        cache.merge(
            &list,
            HashMap::from([("usAAPL".into(), success("usAAPL", 100.0))]),
            100,
        );
        assert!(cache.due(&list, 129).is_empty());
        assert_eq!(cache.due(&list, 130).len(), 2);
        cache.merge(
            &list,
            HashMap::from([("usAAPL".into(), success("usAAPL", 101.0))]),
            130,
        );
        let due = cache.due(&list, 160);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].id, "usAAPL");
        cache.merge(&due, HashMap::new(), 160);
        let snapshot = cache.snapshot(list.clone(), true);
        assert_eq!(snapshot.items[0].quote.as_ref().unwrap().price, 101.0);
        assert!(snapshot.items[0].stale && snapshot.items[1].stale);
        cache.prune(&list[..1]);
        assert_eq!(cache.entries.len(), 1);
        cache.prune(&[]);
        assert!(cache.entries.is_empty());
    }

    #[tokio::test]
    async fn offline_empty_and_cached_do_not_fetch() {
        let state = state();
        state.set_runtime_preferences(true, false).unwrap();
        let snapshot = quotes(&state).await.unwrap();
        assert!(!snapshot.network_enabled);
        assert!(snapshot
            .items
            .iter()
            .all(|item| item.quote.is_none() && item.stale));
        {
            let mut cache = state.markets.cache.lock().unwrap();
            cache.merge(
                &[instrument("sh000001").unwrap()],
                HashMap::from([("sh000001".into(), success("sh000001", 3000.0))]),
                100,
            );
        }
        assert_eq!(
            quotes(&state).await.unwrap().items[0]
                .quote
                .as_ref()
                .unwrap()
                .price,
            3000.0
        );
        state
            .store
            .transaction(|data| {
                data.market_watchlist.clear();
                Ok(())
            })
            .unwrap();
        state.set_runtime_preferences(true, true).unwrap();
        assert!(quotes(&state).await.unwrap().items.is_empty());
        assert!(state.markets.cache.lock().unwrap().entries.is_empty());
        std::fs::remove_dir_all(&state.store.dir).unwrap();
    }

    #[test]
    fn watchlist_roundtrip_limit_and_failed_write() {
        let state = state();
        for id in crate::domain::markets::default_watchlist() {
            remove(&state, id).unwrap();
        }
        assert!(watchlist(&state).unwrap().is_empty());
        let reopened = crate::services::store::Store::open(state.store.dir.clone());
        assert!(reopened.data.lock().unwrap().market_watchlist.is_empty());
        add(&state, "usBRK.B".into()).unwrap();
        add(&state, "usBRK.B".into()).unwrap();
        assert_eq!(watchlist(&state).unwrap().len(), 1);
        assert_eq!(add(&state, "usA,B".into()).unwrap_err(), "invalid_symbol");
        for i in 0..29 {
            add(&state, format!("sh{i:06}")).unwrap();
        }
        assert_eq!(add(&state, "usAAPL".into()).unwrap_err(), "watchlist_full");
        let json = std::fs::read_to_string(state.store.dir.join("calendar-data.json")).unwrap();
        assert!(!json.contains("received_at"));
        std::fs::create_dir(state.store.dir.join("calendar-data.json.tmp")).unwrap();
        assert_eq!(
            remove(&state, "usBRK.B".into()).unwrap_err(),
            "storage_error"
        );
        assert_eq!(watchlist(&state).unwrap().len(), 30);
        std::fs::remove_dir_all(&state.store.dir).unwrap();
    }

    #[tokio::test]
    async fn disabling_notifies_and_invalidates_only_after_persistence() {
        let state = state();
        let notified = state.markets.cancel.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let before = state.markets.cache.lock().unwrap().generation;
        std::fs::create_dir(state.store.dir.join("calendar-data.json.tmp")).unwrap();
        assert!(state.set_runtime_preferences(true, false).is_err());
        assert_eq!(state.markets.cache.lock().unwrap().generation, before);
        std::fs::remove_dir(state.store.dir.join("calendar-data.json.tmp")).unwrap();
        state.set_runtime_preferences(true, false).unwrap();
        assert_eq!(state.markets.cache.lock().unwrap().generation, before + 1);
        tokio::time::timeout(std::time::Duration::from_millis(100), notified)
            .await
            .unwrap();
        std::fs::remove_dir_all(&state.store.dir).unwrap();
    }
}
