import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { shallow } from "zustand/vanilla/shallow";
import {
  DEFAULT_ACCENT,
  DEFAULT_DARK_BACKGROUND,
  DEFAULT_LIGHT_BACKGROUND,
  colorThemes,
  type ColorThemeId,
} from "../data/colors";
import type { Language } from "../data/i18n";
import { resolveLanguage } from "../data/i18n";
import { DEFAULT_MODULES, loadModulePreferences, type ModulePrefs } from "../services/modulePreferences";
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
  weather: WeatherPreferences;
  launchAtLogin: boolean;
  ready: boolean;

  setTheme: (theme: Theme) => void;
  setColorTheme: (theme: ColorThemeId) => void;
  setAccent: (hex: string, dark: boolean) => void;
  setBackground: (hex: string, dark: boolean) => void;
  setGlassOpacity: (opacity: number) => void;
  setLanguage: (language: Language) => void;
  setCalendarPref: <K extends keyof CalendarPrefs>(key: K, value: CalendarPrefs[K]) => void;
  setUpdatePref: <K extends keyof UpdatePrefs>(key: K, value: UpdatePrefs[K]) => void;
  setModulePref: <K extends keyof ModulePrefs>(key: K, value: ModulePrefs[K]) => void;
  setWeatherPref: <K extends keyof WeatherPreferences>(key: K, value: WeatherPreferences[K]) => void;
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
  weather: WeatherPreferences;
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
  weather: loadWeatherPreferences(undefined),
};

function load(): Persisted {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      // One-time migration of the legacy standalone theme preference.
      const legacyTheme = localStorage.getItem("calendar-theme") as Theme | null;
      return legacyTheme ? { ...defaults, theme: legacyTheme, modules: loadModulePreferences(undefined) } : defaults;
    }
    const parsed = JSON.parse(raw) as Partial<Persisted>;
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
      weather: loadWeatherPreferences(parsed.weather),
    };
  } catch {
    return defaults;
  }
}

function persist(state: SettingsState) {
  const data: Persisted = {
    theme: state.theme,
    appearance: state.appearance,
    language: state.language,
    calendar: state.calendar,
    update: state.update,
    modules: state.modules,
    weather: state.weather,
  };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    // ignore quota errors
  }
}

export const useSettingsStore = create<SettingsState>((set, get) => {
  const initial = load();
  return {
    theme: initial.theme,
    appearance: initial.appearance,
    language: initial.language,
    calendar: initial.calendar,
    update: initial.update,
    modules: initial.modules,
    weather: initial.weather,
    launchAtLogin: false,
    ready: false,

    setTheme: (theme) => {
      set({ theme });
      persist(get());
    },
    setColorTheme: (theme) => {
      const palette = colorThemes.find((candidate) => candidate.id === theme);
      if (!palette) return;
      const { id, ...colors } = palette;
      set({ appearance: { ...get().appearance, ...colors, colorTheme: id } });
      persist(get());
    },
    setAccent: (hex, dark) => {
      const appearance = { ...get().appearance };
      if (dark) appearance.darkAccent = hex;
      else appearance.lightAccent = hex;
      set({ appearance });
      persist(get());
    },
    setBackground: (hex, dark) => {
      const appearance = { ...get().appearance };
      if (dark) appearance.darkBackground = hex;
      else appearance.lightBackground = hex;
      set({ appearance });
      persist(get());
    },
    setGlassOpacity: (opacity) => {
      if (!Number.isFinite(opacity)) return;
      set({ appearance: { ...get().appearance, glassOpacity: Math.max(0, Math.min(100, opacity)) } });
      persist(get());
    },
    setLanguage: (language) => {
      set({ language });
      persist(get());
    },
    setCalendarPref: (key, value) => {
      set({ calendar: { ...get().calendar, [key]: value } });
      persist(get());
    },
    setUpdatePref: (key, value) => {
      set({ update: { ...get().update, [key]: value } });
      persist(get());
    },
    setModulePref: (key, value) => {
      set({ modules: { ...get().modules, [key]: value } });
      persist(get());
    },
    setWeatherPref: (key, value) => {
      set({ weather: loadWeatherPreferences({ ...get().weather, [key]: value }) });
      persist(get());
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
  const saved = load();
  useSettingsStore.setState((current) => {
    const appearance = shallow(current.appearance, saved.appearance) ? current.appearance : saved.appearance;
    const calendar = shallow(current.calendar, saved.calendar) ? current.calendar : saved.calendar;
    const update = shallow(current.update, saved.update) ? current.update : saved.update;
    const modules = shallow(current.modules, saved.modules) ? current.modules : saved.modules;
    const weather = shallow(current.weather, saved.weather) ? current.weather : saved.weather;
    if (current.theme === saved.theme && current.language === saved.language
      && appearance === current.appearance && calendar === current.calendar && update === current.update
      && modules === current.modules && weather === current.weather) {
      return current;
    }
    return { ...saved, appearance, calendar, update, modules, weather };
  });
}

// Auxiliary panels run in separate WebViews and need to observe settings saved by the main window.
window.addEventListener("storage", (event) => {
  if (event.key === STORAGE_KEY || event.key === null) syncSettings();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) syncSettings();
});
window.addEventListener("focus", syncSettings);

export async function syncRuntimePreferences() {
  if (!("__TAURI_INTERNALS__" in window)) return;
  const { modules } = useSettingsStore.getState();
  await invoke("runtime_preferences_set", {
    weatherEnabled: modules.weather,
    networkEnabled: modules.network,
  });
}

useSettingsStore.subscribe((state, previous) => {
  if (state.modules !== previous.modules) void syncRuntimePreferences().catch(console.error);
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
  root.style.setProperty("--blue", accent);
  root.style.setProperty("--chip-soft", `color-mix(in srgb, ${accent} 14%, transparent)`);
  root.style.setProperty("--shell-border", `color-mix(in srgb, ${accent} 32%, var(--line))`);
  root.style.setProperty("--surface-3", `color-mix(in srgb, ${accent} 9%, var(--surface-2))`);
  root.style.setProperty("--shell-bg", background);
  root.style.setProperty("--glass-opacity", `${appearance.glassOpacity}%`);
}

export { resolveLanguage };
