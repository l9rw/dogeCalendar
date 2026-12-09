import { useEffect, useMemo, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useInfoStore } from "../stores/infoStore";
import { useSettingsStore } from "../stores/settingsStore";
import { translator } from "../data/i18n";
import type { WeatherInvalidation, WeatherReport } from "../services/ipc";
import { formatTemperature, selectedWeatherForecast, weatherIsStale } from "../services/weatherPresentation";

const ICONS: Record<string, string> = {
  sun: "☀",
  moon: "☾",
  "sun-cloud": "⛅",
  "moon-cloud": "☁",
  cloud: "☁",
  fog: "🌫",
  drizzle: "🌦",
  rain: "🌧",
  snow: "🌨",
  storm: "⛈",
};

function weatherDescription(code: number, fallback: string, inChinese: boolean) {
  if (inChinese) return fallback;
  if (code === 0) return "Clear";
  if (code <= 3) return "Cloudy";
  if (code === 45 || code === 48) return "Fog";
  if (code >= 51 && code <= 57) return "Drizzle";
  if (code >= 61 && code <= 67 || code >= 80 && code <= 82) return "Rain";
  if (code >= 71 && code <= 77 || code === 85 || code === 86) return "Snow";
  if (code >= 95) return "Thunderstorm";
  return "Unknown";
}

function RefreshIcon({ spinning = false }: { spinning?: boolean }) {
  return (
    <svg className={spinning ? "weather-refresh-icon spinning" : "weather-refresh-icon"} viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <path d="M20 11a8 8 0 0 0-14.7-4L3 10m0-4v4h4M4 13a8 8 0 0 0 14.7 4L21 14m0 4v-4h-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// Main and detail are separate WebViews. Load on actual shows, including the
// non-key AppKit detail window, without polling while either panel is hidden.
function useWeatherData(enabled: boolean) {
  const networkEnabled = useSettingsStore((state) => state.modules.network);
  const language = useSettingsStore((state) => state.language);
  useEffect(() => {
    if (!enabled || !("__TAURI_INTERNALS__" in window)) return;
    let active = true;
    const panel = getCurrentWindow();
    const load = () => { if (active) void useInfoStore.getState().loadWeather(); };
    const listeners = [
      listen<WeatherReport>("weather-refreshed", ({ payload }) => { if (active) useInfoStore.getState().applyWeather(payload); }),
      listen<WeatherInvalidation>("weather-invalidated", ({ payload }) => { if (active) useInfoStore.getState().invalidateWeather(payload); }),
      panel.listen(panel.label === "detail" ? "detail-date-changed" : "calendar-opened", load),
      panel.onFocusChanged(load),
    ];
    void Promise.allSettled(listeners).then(load);
    document.addEventListener("visibilitychange", load);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", load);
      for (const listener of listeners) void listener.then((dispose) => dispose()).catch(console.error);
    };
  }, [enabled, networkEnabled, language]);
}

function fetchedTimestamp(seconds: number, inChinese: boolean, unknown: string) {
  const date = new Date(seconds * 1000);
  return Number.isFinite(seconds) && seconds > 0 && !Number.isNaN(date.getTime())
    ? date.toLocaleString(inChinese ? "zh-CN" : "en-US", { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" })
    : unknown;
}

export function HeaderWeather() {
  const enabled = useSettingsStore((state) => state.modules.weather && state.weather.showInHeader);
  const networkEnabled = useSettingsStore((state) => state.modules.network);
  const unit = useSettingsStore((state) => state.weather.temperatureUnit);
  const language = useSettingsStore((state) => state.language);
  const report = useInfoStore((state) => state.weather);
  useWeatherData(enabled);
  if (!enabled || !report) return null;
  const { t, inChinese } = translator(language);
  const data = report.data;
  const stale = !networkEnabled || weatherIsStale(report);
  const temperature = formatTemperature(data.temperature, unit);
  const condition = weatherDescription(data.weather_code, data.description, inChinese);
  const label = `${t(stale ? "weather.cachedLocation" : "weather.currentLocation")}: ${data.location_label}, ${condition}, ${temperature}. ${t("weather.updated")}: ${fetchedTimestamp(data.fetched_at, inChinese, t("weather.unknownTime"))}`;
  return (
    <span className="header-weather" role="img" aria-label={label} title={label} data-stale={stale}>
      <span className="header-weather-place" aria-hidden="true">{data.location_label.split(",")[0].trim()}</span>
      <span aria-hidden="true">{ICONS[data.icon] ?? "☁"}</span>
      <strong aria-hidden="true">{temperature}</strong>
      {stale && <span aria-hidden="true">*</span>}
    </span>
  );
}

export function WeatherCard({ selectedDate }: { selectedDate?: string }) {
  const [refreshing, setRefreshing] = useState(false);
  const modules = useSettingsStore((state) => state.modules);
  const language = useSettingsStore((state) => state.language);
  const unit = useSettingsStore((state) => state.weather.temperatureUnit);
  const { t, inChinese } = useMemo(() => translator(language), [language]);
  const weather = useInfoStore((state) => state.weather);
  const loading = useInfoStore((state) => state.loadingWeather);
  const error = useInfoStore((state) => state.weatherError);
  const loadWeather = useInfoStore((state) => state.loadWeather);

  const weatherEnabled = modules.weather;
  const networkEnabled = modules.network;

  useWeatherData(weatherEnabled);

  const data = weather?.data ?? null;
  const stale = !!weather && (!networkEnabled || weatherIsStale(weather));
  const forecast = weather && selectedDate && !stale ? selectedWeatherForecast(weather, selectedDate) : null;

  const refresh = async () => {
    if (loading || refreshing || !networkEnabled) return;
    setRefreshing(true);
    try {
      await Promise.all([loadWeather(true), new Promise<void>((resolve) => window.setTimeout(resolve, 500))]);
    } finally {
      setRefreshing(false);
    }
  };

  if (!weatherEnabled) return null;
  if (selectedDate && !forecast) return null;

  if (!data && loading && !refreshing) {
    return (
      <div className="weather-card weather-loading">
        <span>{t("weather.loading")}</span>
      </div>
    );
  }

  if (!data) {
    if (!networkEnabled) {
      return (
        <div className="weather-card weather-empty">
          {selectedDate && <span className="weather-context">{selectedDate}: {t("weather.noForecast")}</span>}
          <span className="weather-empty-text">{t("modules.offline")}</span>
        </div>
      );
    }
    return (
      <div className="weather-card weather-empty">
        {selectedDate && <span className="weather-context">{selectedDate}: {t("weather.noForecast")}</span>}
        <span className="weather-empty-text">
          {error ?? t("weather.empty")}
        </span>
        <button
          className="weather-refresh"
           disabled={loading || refreshing}
          onClick={() => void refresh()}
          aria-label={loading || refreshing ? t("weather.refreshing") : t("weather.refresh")}
          title={loading || refreshing ? t("weather.refreshing") : t("weather.refresh")}
        >
          <RefreshIcon spinning={loading || refreshing} />
        </button>
      </div>
    );
  }

  return (
    <div className={`weather-card ${stale ? "stale" : ""}`}>
      <div className="weather-context">
        {selectedDate && <span>{selectedDate}: {t(forecast ? "weather.selectedForecast" : "weather.noForecast")}</span>}
        {!forecast && <span>{t(stale ? "weather.cachedLocation" : "weather.currentLocation")}</span>}
      </div>
      <div className="weather-main">
        <span className="weather-icon" aria-hidden="true">{ICONS[(forecast ?? data).icon] ?? "☁"}</span>
        <div className="weather-temp">
          {forecast ? <strong className="weather-range"><span>{t("weather.high")} {formatTemperature(forecast.temperature_max, unit)}</span><span>{t("weather.low")} {formatTemperature(forecast.temperature_min, unit)}</span></strong>
            : <strong>{formatTemperature(data.temperature, unit)}</strong>}
          <span>{weatherDescription((forecast ?? data).weather_code, (forecast ?? data).description, inChinese)}</span>
        </div>
      </div>
      <div className="weather-meta">
        <span className="weather-place">{data.location_label.split(",")[0].trim()}</span>
        {!forecast && data.apparent_temperature != null && (
          <span>{t("weather.feels")} {formatTemperature(data.apparent_temperature, unit)}</span>
        )}
        {!forecast && data.humidity != null && <span>{t("weather.humidity")} {Math.round(data.humidity)}%</span>}
        {!forecast && data.wind_speed != null && (
          <span>{t("weather.wind")} {Math.round(data.wind_speed)} km/h</span>
        )}
        <span>{t("weather.updated")}: {fetchedTimestamp(data.fetched_at, inChinese, t("weather.unknownTime"))}</span>
      </div>
      <button
        className="weather-refresh"
        disabled={loading || refreshing || !networkEnabled}
        onClick={() => void refresh()}
        aria-label={loading || refreshing ? t("weather.refreshing") : t("weather.refresh")}
        title={loading || refreshing ? t("weather.refreshing") : t("weather.refresh")}
      >
        <RefreshIcon spinning={loading || refreshing} />
      </button>
    </div>
  );
}
