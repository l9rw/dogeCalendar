import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { shallow } from "zustand/vanilla/shallow";
import {
  DEFAULT_ACCENT,
  DEFAULT_DARK_BACKGROUND,
  DEFAULT_LIGHT_BACKGROUND,
  colorThemes,
  accentForeground,
  accentPalette,
  type ColorThemeId,
} from "../data/colors";
import type { Language } from "../data/i18n";
import { resolveLanguage } from "../data/i18n";
import { DEFAULT_MODULES, loadDetailModules, loadModulePreferences, type DetailModule, type DetailModuleId, type ModulePrefs } from "../services/modulePreferences";
import { loadWeatherPreferences, type WeatherPreferences } from "../services/weatherPresentation";
export type { ModulePrefs } from "../services/modulePreferences";

export type Theme = "system" | "light" | "dark";
export type WeekStart = 0 | 1 | 6; // Sunday | Monday | Saturday (JS getDay)

export type Appearance = {
  colorTheme: ColorThemeId;
  lightAccent: string;
  lightBackground: string;
  darkAccent: string;
  darkBackground: string;
  glassOpacity: number;
};

export type CalendarPrefs = {
  weekStart: WeekStart;
  showLunar: boolean;
  showHolidays: boolean;
  showWeekNumbers: boolean;
  keyboardShortcut: boolean;
  customYearSummary: boolean;
  showNextCountdown: boolean;
  yearSummaryTemplate: string;
  returnToTodayOnFirstOpen: boolean;
};

export type UpdatePrefs = {
  autoCheck: boolean;
  includeBeta: boolean;
};

export type SettingsState = {
  theme: Theme;
  appearance: Appearance;
  language: Language;
  calendar: CalendarPrefs;
  update: UpdatePrefs;
  modules: ModulePrefs;
  detailModules: DetailModule[];
  weather: WeatherPreferences;
  marketPinned: boolean;
  launchAtLogin: boolean;
  ready: boolean;
  persistenceError: string | null;
  runtimeError: string | null;
  retryPersistence: () => void;

  setTheme: (theme: Theme) => void;
  setColorTheme: (theme: ColorThemeId) => void;
  setAccent: (hex: string, dark: boolean) => void;
  setBackground: (hex: string, dark: boolean) => void;
  setGlassOpacity: (opacity: number) => void;
  setLanguage: (language: Language) => void;
  setCalendarPref: <K extends keyof CalendarPrefs>(key: K, value: CalendarPrefs[K]) => void;
  setUpdatePref: <K extends keyof UpdatePrefs>(key: K, value: UpdatePrefs[K]) => void;
  setModulePref: <K extends keyof ModulePrefs>(key: K, value: ModulePrefs[K]) => void;
  setDetailModuleVisible: (id: DetailModuleId, visible: boolean) => void;
  moveDetailModule: (id: DetailModuleId, offset: -1 | 1) => void;
  setWeatherPref: <K extends keyof WeatherPreferences>(key: K, value: WeatherPreferences[K]) => void;
  setMarketPinned: (pinned: boolean) => void;
  setLaunchAtLogin: (enabled: boolean) => void;
  hydrateLaunchAtLogin: (enabled: boolean) => void;
};

const STORAGE_KEY = "calendar-settings";

type Persisted = {
  theme: Theme;
  appearance: Appearance;
  language: Language;
  calendar: CalendarPrefs;
  update: UpdatePrefs;
  modules: ModulePrefs;
  detailModules: DetailModule[];
  weather: WeatherPreferences;
  marketPinned: boolean;
};

const defaults: Persisted = {
  theme: "system",
  appearance: {
    colorTheme: "classic",
    lightAccent: DEFAULT_ACCENT,
    lightBackground: DEFAULT_LIGHT_BACKGROUND,
    darkAccent: DEFAULT_ACCENT,
    darkBackground: DEFAULT_DARK_BACKGROUND,
    glassOpacity: 12,
  },
  language: "system",
  calendar: {
    weekStart: 1,
    showLunar: true,
    showHolidays: true,
    showWeekNumbers: false,
    keyboardShortcut: true,
    customYearSummary: false,
    showNextCountdown: true,
    yearSummaryTemplate: "",
    returnToTodayOnFirstOpen: true,
  },
  update: { autoCheck: true, includeBeta: false },
  modules: DEFAULT_MODULES,
  detailModules: loadDetailModules(undefined),
  weather: loadWeatherPreferences(undefined),
  marketPinned: false,
};

function load(): Persisted {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) {
      // One-time migration of the legacy standalone theme preference.
      const legacyTheme = localStorage.getItem("calendar-theme") as Theme | null;
      return legacyTheme ? { ...defaults, theme: legacyTheme, modules: loadModulePreferences(undefined) } : defaults;
    }
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid preferences data; original storage was preserved");
    const parsed = value as Partial<Persisted>;
    const savedOpacity = parsed.appearance?.glassOpacity;
    const { id: colorTheme, ...palette } = colorThemes.find((theme) => theme.id === parsed.appearance?.colorTheme) ?? colorThemes[0];
    return {
      theme: parsed.theme === "light" || parsed.theme === "dark" || parsed.theme === "system" ? parsed.theme : defaults.theme,
      appearance: {
        ...defaults.appearance,
        ...palette,
        ...Object.fromEntries(Object.entries(parsed.appearance ?? {}).filter(([key, value]) => key in defaults.appearance && typeof value === "string" && /^#[\da-f]{6}$/i.test(value))),
        colorTheme,
        glassOpacity: typeof savedOpacity === "number" && Number.isFinite(savedOpacity)
          ? Math.max(0, Math.min(100, savedOpacity))
          : defaults.appearance.glassOpacity,
      },
      language: parsed.language === "zh_CN" || parsed.language === "en_US" || parsed.language === "system" ? parsed.language : defaults.language,
      calendar: {
        ...defaults.calendar,
        ...Object.fromEntries(Object.entries(parsed.calendar ?? {}).filter(([key, value]) => key in defaults.calendar && typeof value === "boolean")),
        weekStart: parsed.calendar?.weekStart === 0 || parsed.calendar?.weekStart === 1 || parsed.calendar?.weekStart === 6 ? parsed.calendar.weekStart : defaults.calendar.weekStart,
        yearSummaryTemplate: typeof parsed.calendar?.yearSummaryTemplate === "string" ? parsed.calendar.yearSummaryTemplate.slice(0, 240) : defaults.calendar.yearSummaryTemplate,
      },
      update: { ...defaults.update, ...Object.fromEntries(Object.entries(parsed.update ?? {}).filter(([key, value]) => key in defaults.update && typeof value === "boolean")) },
      modules: loadModulePreferences(parsed.modules),
      detailModules: loadDetailModules(parsed.detailModules),
      weather: loadWeatherPreferences(parsed.weather),
      marketPinned: parsed.marketPinned === true,
    };
}

function persist(state: Persisted) {
  const data: Persisted = {
    theme: state.theme,
    appearance: state.appearance,
    language: state.language,
    calendar: state.calendar,
    update: state.update,
    modules: state.modules,
    detailModules: state.detailModules,
    weather: state.weather,
    marketPinned: state.marketPinned,
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
}

function mergeSaved(current: SettingsState, saved: Persisted): SettingsState {
  const appearance = shallow(current.appearance, saved.appearance) ? current.appearance : saved.appearance;
  const calendar = shallow(current.calendar, saved.calendar) ? current.calendar : saved.calendar;
  const update = shallow(current.update, saved.update) ? current.update : saved.update;
  const modules = shallow(current.modules, saved.modules) ? current.modules : saved.modules;
  const detailModules = current.detailModules.length === saved.detailModules.length
    && current.detailModules.every((item, i) => shallow(item, saved.detailModules[i])) ? current.detailModules : saved.detailModules;
  const weather = shallow(current.weather, saved.weather) ? current.weather : saved.weather;
  if (current.theme === saved.theme && current.language === saved.language && current.marketPinned === saved.marketPinned
    && appearance === current.appearance && calendar === current.calendar && update === current.update
    && modules === current.modules && detailModules === current.detailModules && weather === current.weather) return current;
  return { ...current, ...saved, appearance, calendar, update, modules, detailModules, weather };
}

export const useSettingsStore = create<SettingsState>((set, get) => {
  let initial = defaults;
  let persistenceError: string | null = null;
  try { initial = load(); } catch (error) { persistenceError = String(error); }
  let retry: ((saved: Persisted) => Persisted) | undefined;
  const commit = (change: (saved: Persisted) => Persisted) => {
    try {
      // Merge a field edit into the latest saved state, not a stale WebView snapshot.
      const next = change(load());
      persist(next);
      retry = undefined;
      set((current) => {
        const merged = mergeSaved(current, next);
        return merged.persistenceError === null ? merged : { ...merged, persistenceError: null };
      });
    } catch (error) {
      retry = change;
      // Do not publish unpersisted preferences or broadcast them to the native layer.
      set({ persistenceError: String(error) });
    }
  };
  return {
    theme: initial.theme,
    appearance: initial.appearance,
    language: initial.language,
    calendar: initial.calendar,
    update: initial.update,
    modules: initial.modules,
    detailModules: initial.detailModules,
    weather: initial.weather,
    marketPinned: initial.marketPinned,
    launchAtLogin: false,
    ready: false,
    persistenceError,
    runtimeError: null,
    retryPersistence: () => {
      if (retry) commit(retry);
      else {
        try { load(); set({ persistenceError: null }); syncSettings(); }
        catch (error) { set({ persistenceError: String(error) }); }
      }
    },

    setTheme: (theme) => {
      commit((saved) => ({ ...saved, theme }));
    },
    setColorTheme: (theme) => {
      const palette = colorThemes.find((candidate) => candidate.id === theme);
      if (!palette) return;
      const { id, ...colors } = palette;
      commit((saved) => ({ ...saved, appearance: { ...saved.appearance, ...colors, colorTheme: id } }));
    },
    setAccent: (hex, dark) => {
      commit((saved) => ({ ...saved, appearance: { ...saved.appearance, [dark ? "darkAccent" : "lightAccent"]: hex } }));
    },
    setBackground: (hex, dark) => {
      commit((saved) => ({ ...saved, appearance: { ...saved.appearance, [dark ? "darkBackground" : "lightBackground"]: hex } }));
    },
    setGlassOpacity: (opacity) => {
      if (!Number.isFinite(opacity)) return;
      commit((saved) => ({ ...saved, appearance: { ...saved.appearance, glassOpacity: Math.max(0, Math.min(100, opacity)) } }));
    },
    setLanguage: (language) => {
      commit((saved) => ({ ...saved, language }));
    },
    setCalendarPref: (key, value) => {
      commit((saved) => ({ ...saved, calendar: { ...saved.calendar, [key]: value } }));
    },
    setUpdatePref: (key, value) => {
      commit((saved) => ({ ...saved, update: { ...saved.update, [key]: value } }));
    },
    setModulePref: (key, value) => {
      commit((saved) => ({ ...saved, modules: { ...saved.modules, [key]: value } }));
    },
    setDetailModuleVisible: (id, visible) => {
      const layout = get().detailModules;
      if (!layout.some((item) => item.id === id && item.visible !== visible)) return;
      commit((saved) => ({ ...saved, detailModules: saved.detailModules.map((item) => item.id === id ? { id, visible } : item) }));
    },
    moveDetailModule: (id, offset) => {
      const layout = get().detailModules;
      const from = layout.findIndex((item) => item.id === id);
      const to = from + offset;
      if (from < 0 || to < 0 || to >= layout.length) return;
      commit((saved) => {
        const next = [...saved.detailModules];
        const from = next.findIndex((item) => item.id === id);
        const to = from + offset;
        if (from >= 0 && to >= 0 && to < next.length) [next[from], next[to]] = [next[to], next[from]];
        return { ...saved, detailModules: next };
      });
    },
    setWeatherPref: (key, value) => {
      commit((saved) => ({ ...saved, weather: loadWeatherPreferences({ ...saved.weather, [key]: value }) }));
    },
    setMarketPinned: (marketPinned) => {
      commit((saved) => ({ ...saved, marketPinned }));
    },
    setLaunchAtLogin: (enabled) => {
      set({ launchAtLogin: enabled });
      // persistence is owned by the OS login manager, not localStorage
    },
    hydrateLaunchAtLogin: (enabled) => {
      set({ launchAtLogin: enabled, ready: true });
    },
  };
});

function syncSettings() {
  let saved: Persisted;
  try { saved = load(); }
  catch (error) { useSettingsStore.setState({ persistenceError: String(error) }); return; }
  useSettingsStore.setState((current) => mergeSaved(current, saved));
}

// Auxiliary panels run in separate WebViews and need to observe settings saved by the main window.
window.addEventListener("storage", (event) => {
  if (event.key === STORAGE_KEY || event.key === null) syncSettings();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) syncSettings();
});
window.addEventListener("focus", syncSettings);

let runtimeSync: Promise<void> | undefined;
export function syncRuntimePreferences(): Promise<void> {
  if (!("__TAURI_INTERNALS__" in window)) return Promise.resolve();
  if (runtimeSync) return runtimeSync;
  runtimeSync = (async () => {
    while (true) {
      const { weather, network } = useSettingsStore.getState().modules;
      try {
        await Promise.resolve().then(() => invoke("runtime_preferences_set", { weatherEnabled: weather, networkEnabled: network }));
      } catch (error) {
        runtimeSync = undefined;
        useSettingsStore.setState({ runtimeError: String(error) });
        throw error;
      }
      const current = useSettingsStore.getState().modules;
      if (current.weather === weather && current.network === network) {
        // Release before publishing/settling: a queued edit must start a new flight.
        runtimeSync = undefined;
        useSettingsStore.setState({ runtimeError: null });
        return;
      }
    }
  })();
  return runtimeSync;
}

useSettingsStore.subscribe((state, previous) => {
  if (state.modules.weather !== previous.modules.weather || state.modules.network !== previous.modules.network) void syncRuntimePreferences().catch(console.error);
});

export function effectiveAppearance(theme: Theme, systemDark: boolean, appearance: Appearance) {
  const dark = theme === "system" ? systemDark : theme === "dark";
  return {
    dark,
    accent: dark ? appearance.darkAccent : appearance.lightAccent,
    background: dark ? appearance.darkBackground : appearance.lightBackground,
  };
}

// Seed and update every WebView with the same palette before its next paint.
export function applyAppearance(theme: Theme, systemDark: boolean, appearance: Appearance) {
  const { dark, accent, background } = effectiveAppearance(theme, systemDark, appearance);
  const root = document.documentElement;
  root.dataset.theme = dark ? "dark" : "light";
  root.dataset.colorTheme = appearance.colorTheme;
  const palette = accentPalette(accent, dark);
  root.style.setProperty("--accent-ink", palette.ink);
  root.style.setProperty("--badge-fill", palette.fill);
  root.style.setProperty("--badge-text", palette.foreground);
  root.style.setProperty("--blue", accent);
  root.style.setProperty("--on-accent", accentForeground(accent));
  root.style.setProperty("--chip-soft", `color-mix(in srgb, ${accent} 14%, transparent)`);
  root.style.setProperty("--shell-border", `color-mix(in srgb, ${accent} 32%, var(--line))`);
  root.style.setProperty("--surface-3", `color-mix(in srgb, ${accent} 9%, var(--surface-2))`);
  root.style.setProperty("--shell-bg", background);
  root.style.setProperty("--glass-opacity", `${appearance.glassOpacity}%`);
}

export { resolveLanguage };
