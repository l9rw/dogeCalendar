import type { WeatherReport } from "./ipc";

export type TemperatureUnit = "celsius" | "fahrenheit";

export type WeatherPreferences = {
  temperatureUnit: TemperatureUnit;
  showInHeader: boolean;
};

export function loadWeatherPreferences(value: Partial<WeatherPreferences> | null | undefined): WeatherPreferences {
  return {
    temperatureUnit: value?.temperatureUnit === "fahrenheit" ? "fahrenheit" : "celsius",
    showInHeader: value?.showInHeader === true,
  };
}

export function convertTemperature(celsius: number, unit: TemperatureUnit = "celsius"): number {
  return unit === "fahrenheit" ? celsius * 9 / 5 + 32 : celsius;
}

export function formatTemperature(celsius: number, unit: TemperatureUnit = "celsius"): string {
  if (!Number.isFinite(celsius)) return "--";
  const rounded = Math.round(convertTemperature(celsius, unit));
  return `${Object.is(rounded, -0) ? 0 : rounded}\u00b0${unit === "fahrenheit" ? "F" : "C"}`;
}

// Keep an already mounted view honest after the native cache's 30-minute TTL.
export function weatherIsStale(report: WeatherReport, now = Date.now()): boolean {
  const fetchedAt = report.data.fetched_at * 1000;
  return report.stale || !Number.isFinite(fetchedAt) || fetchedAt <= 0
    || now - fetchedAt >= 30 * 60 * 1000 || fetchedAt - now > 5 * 60 * 1000;
}

export function selectedWeatherForecast(report: WeatherReport, selectedDate: string, now = Date.now()) {
  if (weatherIsStale(report, now)) return null;
  return report.data.forecast?.find((item) => item.date === selectedDate) ?? null;
}
