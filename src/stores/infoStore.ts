import { create } from "zustand";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  locationApi,
  weatherApi,
  worldTimeApi,
  type City,
  type StoredLocation,
  type WeatherReport,
  type WorldClockSnapshot,
} from "../services/ipc";
import { useSettingsStore, syncRuntimePreferences } from "./settingsStore";
import { resolveLanguage } from "../data/i18n";
let clockSearchRevision = 0;
let lastWeatherRequest = { at: 0, key: "" };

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
  applyWeather: (report: WeatherReport) => void;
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
    if (!useSettingsStore.getState().modules.worldClock || document.hidden) return;
    const clocks = await worldTimeApi.clocks();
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

  loadWeather: async (force = false) => {
    const visible = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window
      ? getCurrentWindow().isVisible().catch(() => false) : !document.hidden;
    if (!useSettingsStore.getState().modules.weather || !await visible()) return;
    const { modules, language: preference } = useSettingsStore.getState();
    if (!modules.weather || get().loadingWeather) return;
    const key = `${modules.network}:${resolveLanguage(preference)}`;
    if (!force && lastWeatherRequest.key === key && Date.now() - lastWeatherRequest.at < 1000) return;
    lastWeatherRequest = { at: Date.now(), key };
    set({ loadingWeather: true, weatherError: null });
    try {
      await syncRuntimePreferences();
      if (!await visible() || !useSettingsStore.getState().modules.weather) return;
      const language = resolveLanguage(useSettingsStore.getState().language);
      const report = await weatherApi.get(language);
      if (useSettingsStore.getState().modules.weather) set({ weather: report });
    } catch (error) {
      set({
        weatherError: error instanceof Error ? error.message : String(error),
      });
    } finally {
      set({ loadingWeather: false });
    }
  },

  applyWeather: (report) => {
    if (useSettingsStore.getState().modules.weather) set({ weather: report });
  },

  clearWeatherCache: async () => {
    await weatherApi.clearCache();
    lastWeatherRequest.at = 0;
    set({ weather: null });
  },

  loadLocation: async () => {
    if (!useSettingsStore.getState().modules.weather || document.hidden) return;
    try {
      await syncRuntimePreferences();
      const location = await locationApi.get();
      set({ location });
    } catch {
      set({ location: null });
    }
  },

  setManualLocation: async (latitude, longitude, label) => {
    const location = await locationApi.setManual(latitude, longitude, label);
    set({ location, weather: null });
    await get().loadWeather(true);
  },

  clearLocation: async () => {
    await locationApi.clear();
    set({ location: null, weather: null });
  },
}));
