export type ModulePrefs = {
  weather: boolean;
  worldClock: boolean;
  almanac: boolean;
  network: boolean;
};

export const DEFAULT_MODULES: ModulePrefs = {
  weather: false,
  worldClock: false,
  almanac: false,
  network: false,
};

// Missing fields in an existing installation retain the pre-module behavior.
// New installations start offline with only the core calendar enabled.
export function loadModulePreferences(value: unknown): ModulePrefs {
  const saved = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return Object.fromEntries(Object.keys(DEFAULT_MODULES).map((key) => [
    key, typeof saved[key] === "boolean" ? saved[key] : true,
  ])) as ModulePrefs;
}

const DEFAULT_DETAIL_MODULES = [
  { id: "lunar", visible: true },
  { id: "countdown", visible: false },
  { id: "weather", visible: true },
  { id: "almanac", visible: true },
] as const;

export type DetailModuleId = typeof DEFAULT_DETAIL_MODULES[number]["id"];
export type DetailModule = { id: DetailModuleId; visible: boolean };

export function loadDetailModules(value: unknown): DetailModule[] {
  const layout: DetailModule[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      const fallback = DEFAULT_DETAIL_MODULES.find(({ id }) => id === item?.id);
      if (!fallback || layout.some(({ id }) => id === fallback.id)) continue;
      layout.push({ id: fallback.id, visible: typeof item.visible === "boolean" ? item.visible : fallback.visible });
    }
  }
  return [...layout, ...DEFAULT_DETAIL_MODULES.filter(({ id }) => !layout.some((item) => item.id === id))];
}

export function isDetailModuleAvailable(id: DetailModuleId, modules: ModulePrefs): boolean {
  return id === "weather" || id === "almanac" ? modules[id] : true;
}
