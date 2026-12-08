import { create } from "zustand";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  locationApi,
  weatherApi,
  worldTimeApi,
  type City,
  type StoredLocation,
  type WeatherReport,
  type WeatherInvalidation,
  type WorldClockSnapshot,
} from "../services/ipc";
import { useSettingsStore, syncRuntimePreferences } from "./settingsStore";
import { resolveLanguage } from "../data/i18n";
let clockSearchRevision = 0;
let clocksRevision = 0;
let lastWeatherRequest = { at: 0, key: "" };
let weatherRevision = 0;
let weatherGeneration = -1;
let weatherFlight: Promise<void> | undefined;
let activeWeatherKey = "";
let reloadWeather = false;
let forceWeather = false;
let changingLocation = false;
let weatherEventsReady = true;
let locationRevision = 0;

const panelVisible = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window
  ? getCurrentWindow().isVisible().catch(() => false) : Promise.resolve(!document.hidden);
const weatherLanguage = () => resolveLanguage(useSettingsStore.getState().language).startsWith("zh") ? "zh" : "en";
const weatherKey = () => `${weatherRevision}:${useSettingsStore.getState().modules.network}:${weatherLanguage()}`;

type InfoState = {
  clocks: WorldClockSnapshot[];
  localClock: WorldClockSnapshot | null;
  use24Hour: boolean;
  weather: WeatherReport | null;
  location: StoredLocation | null;
  searchResults: City[];
  searching: boolean;
  loadingWeather: boolean;
  weatherError: string | null;

  loadClocks: () => Promise<void>;
  loadUse24Hour: () => Promise<void>;
  setUse24Hour: (enabled: boolean) => Promise<void>;
  addClock: (city: City) => Promise<void>;
  removeClock: (timezone: string) => Promise<void>;
  reorderClocks: (timezones: string[]) => Promise<void>;
  search: (query: string) => Promise<void>;

  loadWeather: (force?: boolean) => Promise<void>;
  applyWeather: (report: WeatherReport, cachedFallback?: boolean) => void;
  invalidateWeather: (event: WeatherInvalidation) => void;
  clearWeatherCache: () => Promise<void>;
  loadLocation: () => Promise<void>;
  setManualLocation: (
    latitude: number,
    longitude: number,
    label: string,
  ) => Promise<void>;
  clearLocation: () => Promise<void>;
};

export const useInfoStore = create<InfoState>((set, get) => ({
  clocks: [],
  localClock: null,
  use24Hour: true,
  weather: null,
  location: null,
  searchResults: [],
  searching: false,
  loadingWeather: false,
  weatherError: null,

  loadClocks: async () => {
    const revision = ++clocksRevision;
    if (!useSettingsStore.getState().modules.worldClock || !await panelVisible()) return;
    const clocks = await worldTimeApi.clocks();
    if (revision !== clocksRevision || !useSettingsStore.getState().modules.worldClock) return;
    set({
      clocks: clocks.filter((clock) => clock.timezone !== "local"),
      localClock: clocks.find((clock) => clock.timezone === "local") ?? null,
    });
  },

  loadUse24Hour: async () => {
    const use24Hour = await worldTimeApi.use24Hour();
    set({ use24Hour });
  },

  setUse24Hour: async (enabled) => {
    await worldTimeApi.setUse24Hour(enabled);
    set({ use24Hour: enabled });
    await get().loadClocks();
  },

  addClock: async (city) => {
    await worldTimeApi.add(city.label, city.timezone);
    await get().loadClocks();
  },

  removeClock: async (timezone) => {
    await worldTimeApi.remove(timezone);
    await get().loadClocks();
  },

  reorderClocks: async (timezones) => {
    await worldTimeApi.reorder(timezones);
    await get().loadClocks();
  },

  search: async (query) => {
    const revision = ++clockSearchRevision;
    set({ searching: true, searchResults: [] });
    try {
      const results = await worldTimeApi.search(query);
      if (revision === clockSearchRevision) set({ searchResults: results });
    } catch (error) {
      if (revision === clockSearchRevision) throw error;
    } finally {
      if (revision === clockSearchRevision) set({ searching: false });
    }
  },

  loadWeather: (force = false) => {
    if (!useSettingsStore.getState().modules.weather) return Promise.resolve();
    const key = weatherKey();
    if (changingLocation) { reloadWeather = true; return Promise.resolve(); }
    if (weatherFlight) {
      if (key !== activeWeatherKey) { reloadWeather = true; forceWeather ||= force; }
      return weatherFlight;
    }
    if (!force && lastWeatherRequest.key === key && Date.now() - lastWeatherRequest.at < 1000) return Promise.resolve();
    reloadWeather = true;
    forceWeather ||= force;
    activeWeatherKey = key;
    // Reserve the flight before any async work or callbacks can enqueue another load.
    weatherFlight = Promise.resolve().then(async () => {
      set({ loadingWeather: true, weatherError: null });
      while (reloadWeather && !changingLocation) {
        reloadWeather = false;
        const force = forceWeather;
        forceWeather = false;
        activeWeatherKey = weatherKey();
        const requestKey = activeWeatherKey;
        try {
          if (!useSettingsStore.getState().modules.weather || !await panelVisible()) break;
          await syncRuntimePreferences();
          if (changingLocation || !useSettingsStore.getState().modules.weather || !await panelVisible()) break;
          if (requestKey !== weatherKey()) { reloadWeather = true; continue; }
          lastWeatherRequest = { at: Date.now(), key: requestKey };
          const report = await weatherApi.get(weatherLanguage(), force);
          if (!changingLocation && requestKey === weatherKey()) {
            weatherEventsReady = true;
            get().applyWeather(report, true);
          }
        } catch (error) {
          if (!changingLocation && requestKey === weatherKey()) {
            set({ weatherError: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      // Release before publishing to avoid swallowing an edit during completion.
      weatherFlight = undefined;
      activeWeatherKey = "";
      set({ loadingWeather: false });
    });
    return weatherFlight;
  },

  applyWeather: (report, cachedFallback = false) => {
    const current = get().weather;
    const languageMatches = report.language === weatherLanguage();
    if (changingLocation || !weatherEventsReady || !useSettingsStore.getState().modules.weather
      || report.generation < weatherGeneration || (!languageMatches && (!cachedFallback || !report.from_cache
        || (current?.generation === report.generation && current.language === weatherLanguage())))) return;
    weatherGeneration = report.generation;
    if (current?.generation === report.generation && current.data.fetched_at > report.data.fetched_at) return;
    set({ weather: useSettingsStore.getState().modules.network && languageMatches ? report : { ...report, stale: true }, location: report.location, weatherError: null });
  },

  invalidateWeather: ({ generation, location }) => {
    if (generation <= weatherGeneration) return;
    weatherGeneration = generation;
    weatherEventsReady = true;
    weatherRevision++;
    locationRevision++;
    lastWeatherRequest.at = 0;
    set({ location, weather: null, weatherError: null });
    void get().loadWeather();
  },

  clearWeatherCache: async () => {
    if (changingLocation) throw new Error("Location change in progress");
    changingLocation = true;
    weatherEventsReady = false;
    weatherRevision++;
    try {
      await weatherApi.clearCache();
      set({ weather: null, weatherError: null });
    } finally {
      changingLocation = false;
      lastWeatherRequest.at = 0;
      void get().loadWeather();
    }
  },

  loadLocation: async () => {
    const revision = ++locationRevision;
    if (!useSettingsStore.getState().modules.weather || changingLocation || !await panelVisible()) return;
    try {
      await syncRuntimePreferences();
      const location = await locationApi.get();
      if (revision === locationRevision && !changingLocation) set({ location });
    } catch {
      if (revision === locationRevision && !changingLocation) set({ location: null });
    }
  },

  setManualLocation: async (latitude, longitude, label) => {
    if (changingLocation) throw new Error("Location change in progress");
    changingLocation = true;
    weatherEventsReady = false;
    weatherRevision++;
    locationRevision++;
    try {
      const location = await locationApi.setManual(latitude, longitude, label);
      set({ location, weather: null, weatherError: null });
    } finally {
      changingLocation = false;
      lastWeatherRequest.at = 0;
      void get().loadWeather();
    }
  },

  clearLocation: async () => {
    if (changingLocation) throw new Error("Location change in progress");
    changingLocation = true;
    weatherEventsReady = false;
    weatherRevision++;
    locationRevision++;
    try {
      await locationApi.clear();
      set({ location: null, weather: null, weatherError: null });
    } finally {
      changingLocation = false;
      lastWeatherRequest.at = 0;
      void get().loadWeather();
    }
  },
}));

useSettingsStore.subscribe((next, previous) => {
  if (next.modules.weather === previous.modules.weather && next.modules.network === previous.modules.network
    && next.language === previous.language) return;
  weatherRevision++;
  lastWeatherRequest.at = 0;
  if (!next.modules.weather) useInfoStore.setState({ weather: null, weatherError: null });
  else if (!next.modules.network) {
    const weather = useInfoStore.getState().weather;
    if (weather) useInfoStore.setState({ weather: { ...weather, stale: true } });
  }
  // Visible consumers initiate the new request; an existing request must still
  // finish with the latest preferences rather than publish its old result.
  if (weatherFlight) reloadWeather = true;
});
