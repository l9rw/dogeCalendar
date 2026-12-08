use serde::Deserialize;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

type LabelCache = Vec<((u64, u64, String), Instant, Result<String, String>)>;
static LABELS: OnceLock<Mutex<LabelCache>> = OnceLock::new();

// Keyless reverse-geocoding endpoint. `localityLanguage` controls the
// language of the returned locality names so the weather location label
// follows the app's configured language.
const ENDPOINT: &str = "https://api.bigdatacloud.net/data/reverse-geocode-client";

#[derive(Debug, Deserialize)]
struct ReverseResponse {
    #[serde(default)]
    city: Option<String>,
    #[serde(default)]
    locality: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default, rename = "principalSubdivision")]
    principal_subdivision: Option<String>,
}

pub async fn resolve_label(
    client: &reqwest::Client,
    latitude: f64,
    longitude: f64,
    language: &str,
) -> Result<String, String> {
    let key = (
        latitude.to_bits(),
        longitude.to_bits(),
        language.to_string(),
    );
    let cache = LABELS.get_or_init(|| Mutex::new(Vec::new()));
    {
        let cache = cache.lock().map_err(|e| e.to_string())?;
        if let Some((_, _, result)) = cache.iter().find(|(k, at, result)| {
            k == &key
                && at.elapsed() < Duration::from_secs(if result.is_ok() { 6 * 3600 } else { 60 })
        }) {
            return result.clone();
        }
    }
    let result = resolve_uncached(client, latitude, longitude, language).await;
    let mut cache = cache.lock().map_err(|e| e.to_string())?;
    cache.retain(|(k, _, _)| k != &key);
    if cache.len() >= 32 {
        let _ = cache.remove(0);
    }
    cache.push((key, Instant::now(), result.clone()));
    result
}

async fn resolve_uncached(
    client: &reqwest::Client,
    latitude: f64,
    longitude: f64,
    language: &str,
) -> Result<String, String> {
    let url = format!(
        "{ENDPOINT}?latitude={lat}&longitude={lon}&localityLanguage={lang}",
        lat = latitude,
        lon = longitude,
        lang = language
    );
    let response = client
        .get(&url)
        .timeout(Duration::from_millis(800))
        .send()
        .await
        .map_err(|err| format!("反向定位请求失败: {err}"))?;
    let response = response.error_for_status().map_err(|err| err.to_string())?;
    let body: ReverseResponse = response
        .json()
        .await
        .map_err(|err| format!("解析反向定位数据失败: {err}"))?;

    let city = body
        .city
        .or(body.locality)
        .or(body.name)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let label = city.unwrap_or_else(|| {
        body.principal_subdivision
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "当前位置".to_string())
    });
    Ok(label)
}
