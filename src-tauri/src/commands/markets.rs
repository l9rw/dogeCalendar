use crate::domain::markets::{MarketInstrument, MarketSnapshot};
use crate::services::markets;
use crate::state::AppState;
use tauri::State;

#[tauri::command]
pub fn market_presets() -> Vec<MarketInstrument> {
    crate::domain::markets::presets()
}

#[tauri::command]
pub fn market_watchlist(state: State<'_, AppState>) -> Result<Vec<MarketInstrument>, String> {
    markets::watchlist(&state)
}

#[tauri::command]
pub fn market_add(state: State<'_, AppState>, id: String) -> Result<Vec<MarketInstrument>, String> {
    markets::add(&state, id)
}

#[tauri::command]
pub fn market_remove(
    state: State<'_, AppState>,
    id: String,
) -> Result<Vec<MarketInstrument>, String> {
    markets::remove(&state, id)
}

#[tauri::command]
pub async fn market_quotes(state: State<'_, AppState>) -> Result<MarketSnapshot, String> {
    markets::quotes(&state).await
}
