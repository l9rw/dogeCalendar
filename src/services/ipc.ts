import { invoke } from "@tauri-apps/api/core";

export type City = {
  label: string;
  timezone: string;
  country?: string;
};

export type WorldClockSnapshot = {
  label: string;
  timezone: string;
  time_24: string;
  time_12: string;
  date: string;
  weekday: string;
  offset_label: string;
  offset_minutes: number;
  is_today: boolean;
  is_dst: boolean | null;
};

export type StoredLocation = {
  latitude: number;
  longitude: number;
  label: string;
  source: string;
  fetched_at?: number | null;
};

export type LocationCandidate = {
  name: string;
  latitude: number;
  longitude: number;
  country?: string;
  admin1?: string;
};

export type CachedWeather = {
  temperature: number;
  apparent_temperature?: number;
  weather_code: number;
  description: string;
  icon: string;
  wind_speed?: number;
  humidity?: number;
  is_day: boolean;
  location_label: string;
  fetched_at: number;
  forecast: WeatherForecast[];
};

export type WeatherForecast = {
  date: string;
  temperature_max: number;
  temperature_min: number;
  weather_code: number;
  description: string;
  icon: string;
};

export type WeatherReport = {
  data: CachedWeather;
  from_cache: boolean;
  stale: boolean;
  generation: number;
  language: string;
  location: StoredLocation | null;
};

export type WeatherInvalidation = {
  generation: number;
  location: StoredLocation | null;
};

export type UpdateCheck = {
  currentVersion: string;
  hasRelease: boolean;
  release: { version: string; url: string } | null;
};

export type UpdateStatus =
  | "idle"
  | "checking"
  | "current"
  | "unreleased"
  | "available"
  | "installing"
  | "error";

export type UpdateProgress = {
  version: string;
  phase: "checking" | "downloading" | "installing";
  downloaded: number;
  total: number | null;
};

export const worldTimeApi = {
  listCities: () => invoke<City[]>("world_time_list_cities"),
  search: (query: string) => invoke<City[]>("world_time_search", { query }),
  clocks: () => invoke<WorldClockSnapshot[]>("world_time_clocks", {
    localTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }),
  use24Hour: () => invoke<boolean>("world_time_use_24_hour"),
  setUse24Hour: (enabled: boolean) =>
    invoke<void>("world_time_set_use_24_hour", { enabled }),
  add: (label: string, timezone: string) =>
    invoke<void>("world_time_add", { label, timezone }),
  remove: (timezone: string) =>
    invoke<void>("world_time_remove", { timezone }),
  reorder: (timezones: string[]) =>
    invoke<void>("world_time_reorder", { timezones }),
};

export const locationApi = {
  search: (query: string, language: string) => invoke<LocationCandidate[]>("location_search", { query, language }),
  get: () => invoke<StoredLocation | null>("location_get"),
  setManual: (latitude: number, longitude: number, label: string) =>
    invoke<StoredLocation>("location_set_manual", { latitude, longitude, label }),
  clear: () => invoke<void>("location_clear"),
};

export const weatherApi = {
  get: (language?: string, force = false) => invoke<WeatherReport>("weather_get", { language, force }),
  clearCache: () => invoke<void>("weather_clear_cache"),
};

export type MarketGroup = "cn" | "hk" | "us" | "macro";
export type MarketInstrument = {
  id: string;
  name_zh: string;
  name_en: string;
  group: MarketGroup;
  kind: "stock" | "index" | "commodity" | "yield" | "fx";
  unit: string;
  source: string;
  delay_seconds: number | null;
};
export type MarketQuote = {
  price: number;
  change: number | null;
  change_percent: number | null;
  as_of: number;
  received_at: number;
};
export type MarketItem = {
  instrument: MarketInstrument;
  quote: MarketQuote | null;
  stale: boolean;
  error: string | null;
};
export type MarketSnapshot = { items: MarketItem[]; network_enabled: boolean };

export const marketApi = {
  presets: () => invoke<MarketInstrument[]>("market_presets"),
  watchlist: () => invoke<MarketInstrument[]>("market_watchlist"),
  add: (id: string) => invoke<MarketInstrument[]>("market_add", { id }),
  remove: (id: string) => invoke<MarketInstrument[]>("market_remove", { id }),
  quotes: () => invoke<MarketSnapshot>("market_quotes"),
};

export const autostartApi = {
  get: () => invoke<boolean>("autostart_get"),
  set: (enabled: boolean) => invoke<boolean>("autostart_set", { enabled }),
};

export const updateApi = {
  check: (includeBeta: boolean) =>
    invoke<UpdateCheck>("check_for_updates", { includeBeta }),
  install: (version: string, includeBeta: boolean) =>
    invoke<void>("install_update", { version, includeBeta }),
  cancel: () => invoke<void>("cancel_update"),
};
