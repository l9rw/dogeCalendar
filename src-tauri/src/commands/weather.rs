use tauri::State;

use crate::domain::WeatherReport;
use crate::services::weather::WeatherRuntime;
use crate::state::AppState;

#[tauri::command]
pub async fn weather_get(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
    language: Option<String>,
    force: Option<bool>,
) -> Result<WeatherReport, String> {
    WeatherRuntime::new(&state, app)
        .get(language.as_deref().unwrap_or("en"), force.unwrap_or(false))
        .await
}

#[tauri::command]
pub fn weather_clear_cache(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    WeatherRuntime::new(&state, app).clear_cache()
}
