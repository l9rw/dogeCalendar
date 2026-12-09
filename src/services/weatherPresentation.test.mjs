import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { convertTemperature, formatTemperature, loadWeatherPreferences, selectedWeatherForecast, weatherIsStale } from "./weatherPresentation.ts";
import { translator } from "../data/i18n.ts";

const now = Date.UTC(2026, 11, 2, 8);
const forecast = [
  { date: "2026-12-02", temperature_min: -5, temperature_max: 3, weather_code: 0, description: "", icon: "sun" },
  { date: "2026-12-03", temperature_min: -10, temperature_max: -2, weather_code: 71, description: "", icon: "snow" },
];
const report = { stale: false, from_cache: false, data: { fetched_at: now / 1000, forecast } };

test("Celsius is the default and Fahrenheit conversion handles negative values and ranges", () => {
  assert.equal(convertTemperature(-40, "fahrenheit"), -40);
  assert.equal(convertTemperature(-10, "fahrenheit"), 14);
  assert.equal(convertTemperature(0, "fahrenheit"), 32);
  assert.equal(convertTemperature(100, "fahrenheit"), 212);
  assert.equal(convertTemperature(-12.5), -12.5);
  assert.equal(formatTemperature(-10, "fahrenheit"), "14°F");
  assert.equal(formatTemperature(3), "3°C");
  assert.equal(formatTemperature(-0.1), "0°C");
  assert.equal(formatTemperature(NaN), "--");
  assert.equal(formatTemperature(forecast[1].temperature_min, "fahrenheit"), "14°F");
  assert.equal(formatTemperature(forecast[1].temperature_max, "fahrenheit"), "28°F");
});

test("weather preferences default to Celsius and no header for legacy or invalid values", () => {
  for (const value of [undefined, null, {}, { temperatureUnit: "kelvin", showInHeader: "true" }]) {
    assert.deepEqual(loadWeatherPreferences(value), { temperatureUnit: "celsius", showInHeader: false });
  }
  assert.deepEqual(loadWeatherPreferences({ temperatureUnit: "fahrenheit", showInHeader: true }), { temperatureUnit: "fahrenheit", showInHeader: true });
});

test("forecast selection matches exact payload date, never array index or current conditions", () => {
  assert.equal(selectedWeatherForecast(report, "2026-12-03", now), forecast[1]);
  assert.equal(selectedWeatherForecast(report, "2026-12-02", now), forecast[0]);
  for (const date of ["2026-12-01", "2026-12-04", "2026-12-3", "", "2026-12-03T00:00:00Z"]) {
    assert.equal(selectedWeatherForecast(report, date, now), null);
  }
});

test("stale, expired and unknown-timestamp payloads cannot describe a selected date", () => {
  assert.equal(weatherIsStale(report, now), false);
  assert.equal(selectedWeatherForecast({ ...report, stale: true }, "2026-12-02", now), null);
  assert.equal(selectedWeatherForecast(report, "2026-12-02", now + 30 * 60 * 1000), null);
  assert.equal(selectedWeatherForecast({ ...report, data: { ...report.data, fetched_at: 0 } }, "2026-12-02", now), null);
  assert.equal(selectedWeatherForecast({ ...report, data: { ...report.data, fetched_at: NaN } }, "2026-12-02", now), null);
});

test("date cards hide unavailable forecasts and restore weather for matching dates without changing the header", async (t) => {
  t.mock.method(Date, "now", () => now);
  const settings = {
    modules: { weather: true, network: true }, language: "en_US",
    weather: { temperatureUnit: "celsius", showInHeader: true },
  };
  const currentReport = {
    ...report,
    data: { ...report.data, location_label: "Test city", temperature: 20, weather_code: 0, description: "Clear", icon: "sun" },
  };
  const info = { weather: currentReport, loadingWeather: false, weatherError: null, loadWeather: async () => {} };
  const source = await readFile(new URL("../components/WeatherCard.tsx", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    fileName: "WeatherCard.tsx",
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const dependencies = {
    "@tauri-apps/api/event": {},
    "@tauri-apps/api/window": {},
    "../stores/infoStore": { useInfoStore: (select) => select(info) },
    "../stores/settingsStore": { useSettingsStore: (select) => select(settings) },
    "../data/i18n": { translator },
    "../services/weatherPresentation": { formatTemperature, selectedWeatherForecast, weatherIsStale },
  };
  const require = createRequire(import.meta.url);
  const components = {};
  new Function("require", "exports", compiled)((name) => dependencies[name] ?? require(name), components);
  const renderDate = (selectedDate) => renderToStaticMarkup(createElement(components.WeatherCard, { selectedDate }));
  const renderHeader = () => renderToStaticMarkup(createElement(components.HeaderWeather));

  const matching = renderDate("2026-12-03");
  assert.match(matching, /weather-card/);
  assert.match(matching, /weather-range/);
  assert.ok(matching.includes(formatTemperature(-10)));
  assert.ok(!matching.includes(formatTemperature(20)));
  const header = renderHeader();
  assert.match(header, /header-weather/);
  assert.ok(header.includes(formatTemperature(20)));
  for (const date of ["2026-12-01", "2026-12-04", "2027-01-01"]) {
    assert.equal(renderDate(date), "");
    assert.equal(renderHeader(), header);
  }
  assert.equal(renderDate("2026-12-03"), matching);

  for (const unavailable of [
    null,
    { ...currentReport, stale: true },
    { ...currentReport, data: { ...currentReport.data, forecast: [] } },
    { ...currentReport, data: { ...currentReport.data, fetched_at: now / 1000 - 30 * 60 } },
  ]) {
    info.weather = unavailable;
    assert.equal(renderDate("2026-12-03"), "");
  }
  info.weather = null;
  info.loadingWeather = true;
  assert.equal(renderDate("2026-12-03"), "");
  info.loadingWeather = false;
  info.weatherError = "Weather unavailable";
  assert.equal(renderDate("2026-12-03"), "");
  info.weatherError = null;
  info.weather = currentReport;
  settings.modules.network = false;
  assert.equal(renderDate("2026-12-03"), "");
  assert.match(renderHeader(), /header-weather/);
  settings.modules.network = true;
  assert.equal(renderDate("2026-12-03"), matching);
});

test("weather settings and date-context labels are available in both languages", () => {
  for (const language of ["zh_CN", "en_US"]) {
    const { t } = translator(language);
    for (const key of ["unit", "celsius", "fahrenheit", "showInHeader", "showInHeaderHint", "selectedForecast", "noForecast", "currentLocation", "cachedLocation", "updated", "unknownTime", "high", "low"]) {
      assert.notEqual(t(`weather.${key}`), `weather.${key}`);
    }
  }
});
