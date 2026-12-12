import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import ts from "typescript";

test("settings synchronize across windows without redundant notifications", async (t) => {
  const originals = new Map(["window", "document", "localStorage"].map((key) => [
    key, Object.getOwnPropertyDescriptor(globalThis, key),
  ]));
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { hidden: false });
  const storage = new Map();
  Object.assign(globalThis, {
    window,
    document,
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
  });
  t.after(() => {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });

  const source = await readFile(new URL("../stores/settingsStore.ts", import.meta.url), "utf8");
  let compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  for (const specifier of ["zustand", "zustand/vanilla/shallow", "@tauri-apps/api/core", "../data/colors", "../data/i18n", "../services/modulePreferences", "../services/weatherPresentation"]) {
    const resolved = specifier.startsWith(".")
      ? new URL(`${specifier}.ts`, import.meta.url).href
      : import.meta.resolve(specifier);
    compiled = compiled.replaceAll(`"${specifier}"`, JSON.stringify(resolved));
  }
  const storeUrl = `data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`;
  const { useSettingsStore, effectiveAppearance, applyAppearance } = await import(storeUrl);
  assert.equal(useSettingsStore.getState().appearance.colorTheme, "classic");
  assert.equal(useSettingsStore.getState().calendar.returnToTodayOnFirstOpen, true);
  useSettingsStore.getState().setTheme("dark");
  let notifications = 0;
  const unsubscribe = useSettingsStore.subscribe(() => notifications++);
  t.after(unsubscribe);
  const saved = () => JSON.parse(storage.get("calendar-settings"));
  const save = (value) => storage.set("calendar-settings", JSON.stringify(value));
  const storageEvent = (key) => {
    const event = new Event("storage");
    Object.defineProperty(event, "key", { value: key });
    window.dispatchEvent(event);
  };

  await t.test("unchanged focus and visibility keep the state and references", () => {
    const before = useSettingsStore.getState();
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    storageEvent("calendar-settings");
    assert.equal(notifications, 0);
    assert.equal(useSettingsStore.getState(), before);
  });

  await t.test("language changes preserve unrelated preferences and actions", () => {
    const before = useSettingsStore.getState();
    save({ ...saved(), language: "en_US" });
    storageEvent("calendar-settings");
    const after = useSettingsStore.getState();
    assert.equal(notifications, 1);
    assert.equal(after.language, "en_US");
    for (const key of ["appearance", "calendar", "update", "modules", "setTheme", "ready", "launchAtLogin"]) {
      assert.equal(after[key], before[key]);
    }
    window.dispatchEvent(new Event("focus"));
    assert.equal(notifications, 1);
  });

  await t.test("hidden windows defer visibility sync and refresh when shown", () => {
    const before = useSettingsStore.getState();
    const value = saved();
    value.calendar.weekStart = 0;
    save(value);
    document.hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(useSettingsStore.getState(), before);
    document.hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    const after = useSettingsStore.getState();
    assert.equal(after.calendar.weekStart, 0);
    assert.notEqual(after.calendar, before.calendar);
    assert.equal(after.appearance, before.appearance);
    assert.equal(notifications, 2);
  });

  await t.test("storage clear restores defaults and unrelated keys do not sync", () => {
    save({ ...saved(), theme: "light" });
    storageEvent("unrelated-key");
    assert.equal(useSettingsStore.getState().theme, "dark");
    storage.clear();
    storageEvent(null);
    assert.equal(useSettingsStore.getState().theme, "system");
    assert.equal(useSettingsStore.getState().language, "system");
    assert.equal(useSettingsStore.getState().calendar.weekStart, 1);
    assert.equal(notifications, 3);
  });

  await t.test("focus recovers missed storage changes without disturbing OS state", () => {
    useSettingsStore.getState().hydrateLaunchAtLogin(true);
    const before = useSettingsStore.getState();
    const count = notifications;
    save({
      theme: before.theme,
      language: before.language,
      appearance: { ...before.appearance, glassOpacity: 60 },
      calendar: before.calendar,
      update: { ...before.update, autoCheck: false },
      modules: before.modules,
    });
    window.dispatchEvent(new Event("focus"));
    const after = useSettingsStore.getState();
    assert.equal(after.appearance.glassOpacity, 60);
    assert.equal(after.update.autoCheck, false);
    assert.equal(after.calendar, before.calendar);
    assert.equal(after.launchAtLogin, true);
    assert.equal(after.ready, true);
    assert.equal(after.setAccent, before.setAccent);
    assert.equal(notifications, count + 1);
    window.dispatchEvent(new Event("focus"));
    assert.equal(notifications, count + 1);
  });

  await t.test("module preferences synchronize without replacing unrelated settings", () => {
    const before = useSettingsStore.getState();
    const count = notifications;
    save({ ...saved(), modules: { ...before.modules, weather: !before.modules.weather } });
    storageEvent("calendar-settings");
    const after = useSettingsStore.getState();
    assert.equal(after.modules.weather, !before.modules.weather);
    assert.notEqual(after.modules, before.modules);
    for (const key of ["appearance", "calendar", "update"]) assert.equal(after[key], before[key]);
    window.dispatchEvent(new Event("focus"));
    assert.equal(notifications, count + 1);
  });

  await t.test("personal countdown footer preference defaults on and synchronizes across windows", () => {
    assert.equal(useSettingsStore.getState().calendar.showNextCountdown, true);
    useSettingsStore.getState().setCalendarPref("showNextCountdown", false);
    assert.equal(saved().calendar.showNextCountdown, false);
    const { showNextCountdown, ...oldCalendar } = saved().calendar;
    save({ ...saved(), calendar: oldCalendar });
    storageEvent("calendar-settings");
    assert.equal(useSettingsStore.getState().calendar.showNextCountdown, true);
  });

  await t.test("detail modules persist moves and visibility without changing global settings", () => {
    const before = useSettingsStore.getState();
    const { moveDetailModule, setDetailModuleVisible } = before;
    const ids = () => saved().detailModules.map(({ id }) => id);
    assert.equal(before.detailModules.find(({ id }) => id === "countdown").visible, false);
    moveDetailModule("lunar", -1);
    moveDetailModule("almanac", 1);
    setDetailModuleVisible("countdown", false);
    assert.equal(useSettingsStore.getState(), before);

    moveDetailModule("countdown", -1);
    setDetailModuleVisible("countdown", true);
    setDetailModuleVisible("weather", false);
    assert.deepEqual(ids(), ["countdown", "lunar", "weather", "almanac"]);
    assert.deepEqual(saved().detailModules.map(({ visible }) => visible), [true, true, false, true]);
    setDetailModuleVisible("countdown", false);
    moveDetailModule("countdown", 1);
    setDetailModuleVisible("countdown", true);
    assert.deepEqual(ids(), ["lunar", "countdown", "weather", "almanac"]);
    assert.deepEqual(saved().detailModules, useSettingsStore.getState().detailModules);
    for (const key of ["calendar", "weather", "modules"]) assert.equal(useSettingsStore.getState()[key], before[key]);
  });

  await t.test("detail layout syncs in open and reopened windows and defaults safely on upgrade", () => {
    const before = useSettingsStore.getState();
    const count = notifications;
    const reversed = [...before.detailModules].reverse().map((item) => ({ ...item, visible: false }));
    save({ ...saved(), detailModules: reversed });
    storageEvent("calendar-settings");
    const after = useSettingsStore.getState();
    assert.deepEqual(after.detailModules, reversed);
    assert.equal(after.calendar, before.calendar);
    assert.equal(after.modules, before.modules);
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(useSettingsStore.getState(), after);
    assert.equal(notifications, count + 1);

    const { detailModules, ...legacy } = saved();
    save(legacy);
    document.hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(useSettingsStore.getState(), after);
    document.hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    assert.deepEqual(useSettingsStore.getState().detailModules.filter(({ visible }) => visible).map(({ id }) => id), ["lunar", "weather", "almanac"]);
    assert.equal(useSettingsStore.getState().modules, before.modules);
  });

  await t.test("custom year summary persists and synchronizes across windows", () => {
    const store = useSettingsStore.getState();
    assert.equal(store.calendar.customYearSummary, false);
    assert.equal(store.calendar.yearSummaryTemplate, "");
    const template = "{date:yyyy-MM-dd} {workdays}/{restdays}";
    store.setCalendarPref("customYearSummary", true);
    store.setCalendarPref("yearSummaryTemplate", template);
    assert.equal(saved().calendar.yearSummaryTemplate, template);
    const before = useSettingsStore.getState();
    const count = notifications;
    save({ ...saved(), calendar: { ...before.calendar, yearSummaryTemplate: "Fixed text" } });
    storageEvent("calendar-settings");
    assert.equal(useSettingsStore.getState().calendar.yearSummaryTemplate, "Fixed text");
    assert.equal(useSettingsStore.getState().calendar.customYearSummary, true);
    assert.equal(useSettingsStore.getState().appearance, before.appearance);
    assert.equal(notifications, count + 1);
    window.dispatchEvent(new Event("focus"));
    assert.equal(notifications, count + 1);
  });

  await t.test("old or invalid year-summary preferences use defaults and keep empty templates", () => {
    const { customYearSummary, yearSummaryTemplate, ...oldCalendar } = useSettingsStore.getState().calendar;
    save({ ...saved(), calendar: oldCalendar });
    storageEvent("calendar-settings");
    assert.equal(useSettingsStore.getState().calendar.customYearSummary, false);
    assert.equal(useSettingsStore.getState().calendar.yearSummaryTemplate, "");
    for (const invalid of [null, 42, true, {}, []]) {
      save({ ...saved(), calendar: { ...oldCalendar, customYearSummary: "true", yearSummaryTemplate: invalid } });
      window.dispatchEvent(new Event("focus"));
      assert.equal(useSettingsStore.getState().calendar.customYearSummary, false);
      assert.equal(useSettingsStore.getState().calendar.yearSummaryTemplate, "");
    }
    save({ ...saved(), calendar: { ...oldCalendar, customYearSummary: true, yearSummaryTemplate: "" } });
    storageEvent("calendar-settings");
    assert.equal(useSettingsStore.getState().calendar.customYearSummary, true);
    assert.equal(useSettingsStore.getState().calendar.yearSummaryTemplate, "");
    save({ ...saved(), calendar: { ...oldCalendar, yearSummaryTemplate: "a".repeat(300) } });
    storageEvent("calendar-settings");
    assert.equal(useSettingsStore.getState().calendar.yearSummaryTemplate.length, 240);
  });

  await t.test("old and invalid palette settings keep classic and existing custom colors", () => {
    const before = useSettingsStore.getState();
    const { colorTheme, ...appearance } = before.appearance;
    save({ ...saved(), appearance: { ...appearance, lightAccent: "#123456", darkBackground: "#121212" } });
    storageEvent("calendar-settings");
    const after = useSettingsStore.getState();
    assert.equal(after.appearance.colorTheme, "classic");
    assert.equal(after.appearance.lightAccent, "#123456");
    assert.equal(after.appearance.darkBackground, "#121212");
    const count = notifications;
    for (const invalid of ["unknown", "#123456", null, 42]) {
      save({ ...saved(), appearance: { ...after.appearance, colorTheme: invalid } });
      storageEvent("calendar-settings");
      assert.equal(useSettingsStore.getState().appearance, after.appearance);
      assert.equal(notifications, count);
    }
  });

  await t.test("presets apply both color modes without changing unrelated preferences", async () => {
    const { colorThemes } = await import("../data/colors.ts");
    assert.equal(colorThemes.length, 5);
    assert.equal(new Set(colorThemes.map((palette) => palette.id)).size, 5);
    useSettingsStore.getState().setGlassOpacity(43);
    for (const palette of colorThemes) {
      const before = useSettingsStore.getState();
      before.setColorTheme(palette.id);
      const after = useSettingsStore.getState();
      assert.equal(after.appearance.colorTheme, palette.id);
      for (const key of ["lightAccent", "lightBackground", "darkAccent", "darkBackground"]) {
        assert.equal(after.appearance[key], palette[key]);
      }
      assert.equal(after.appearance.glassOpacity, 43);
      for (const key of ["theme", "language", "calendar", "update", "modules", "ready", "launchAtLogin"]) {
        assert.equal(after[key], before[key]);
      }
      assert.deepEqual(saved().appearance, after.appearance);
    }
    const before = useSettingsStore.getState();
    before.setColorTheme("unknown");
    assert.equal(useSettingsStore.getState(), before);
  });

  await t.test("palette-only storage changes synchronize and hydrate preset defaults", () => {
    const before = useSettingsStore.getState();
    const count = notifications;
    save({ ...saved(), appearance: { ...before.appearance, colorTheme: "coral" } });
    storageEvent("calendar-settings");
    const after = useSettingsStore.getState();
    assert.equal(after.appearance.colorTheme, "coral");
    assert.equal(after.appearance.lightAccent, before.appearance.lightAccent);
    assert.equal(after.appearance.glassOpacity, before.appearance.glassOpacity);
    for (const key of ["theme", "calendar", "modules", "setColorTheme"]) assert.equal(after[key], before[key]);
    assert.equal(notifications, count + 1);
    window.dispatchEvent(new Event("focus"));
    assert.equal(notifications, count + 1);

    save({ ...saved(), appearance: { colorTheme: "emerald" } });
    storageEvent("calendar-settings");
    assert.equal(useSettingsStore.getState().appearance.lightBackground, "#F7FBFA");
    assert.equal(useSettingsStore.getState().appearance.darkAccent, "#2DD4BF");
  });

  await t.test("hidden auxiliary windows refresh a changed palette when shown or focused", () => {
    const before = useSettingsStore.getState();
    save({ ...saved(), appearance: { colorTheme: "indigo" } });
    document.hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(useSettingsStore.getState(), before);
    document.hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(useSettingsStore.getState().appearance.colorTheme, "indigo");
    save({ ...saved(), appearance: { colorTheme: "cobalt" } });
    window.dispatchEvent(new Event("focus"));
    assert.equal(useSettingsStore.getState().appearance.colorTheme, "cobalt");
  });

  await t.test("custom colors survive color-mode changes and can restore their palette", () => {
    const store = useSettingsStore.getState();
    store.setGlassOpacity(43);
    store.setColorTheme("coral");
    store.setAccent("#ABCDEF", false);
    store.setBackground("#101010", true);
    const appearance = useSettingsStore.getState().appearance;
    assert.equal(appearance.colorTheme, "coral");
    assert.equal(saved().appearance.lightAccent, "#ABCDEF");
    for (const mode of ["light", "dark", "system"]) {
      useSettingsStore.getState().setTheme(mode);
      assert.equal(useSettingsStore.getState().appearance, appearance);
    }
    assert.deepEqual(effectiveAppearance("system", false, appearance), { dark: false, accent: "#ABCDEF", background: "#FAF8F6" });
    assert.deepEqual(effectiveAppearance("system", true, appearance), { dark: true, accent: "#FB7152", background: "#101010" });
    useSettingsStore.getState().setColorTheme(appearance.colorTheme);
    assert.equal(useSettingsStore.getState().appearance.lightAccent, "#E14D2A");
    assert.equal(useSettingsStore.getState().appearance.darkBackground, "#161312");
  });

  await t.test("initial and runtime appearance share the same root palette variables", () => {
    const properties = new Map();
    document.documentElement = { dataset: {}, style: { setProperty: (key, value) => properties.set(key, value) } };
    const appearance = useSettingsStore.getState().appearance;
    applyAppearance("system", false, appearance);
    assert.equal(document.documentElement.dataset.theme, "light");
    assert.equal(document.documentElement.dataset.colorTheme, "coral");
    assert.equal(properties.get("--blue"), "#E14D2A");
    assert.equal(properties.get("--shell-bg"), "#FAF8F6");
    assert.equal(properties.get("--glass-opacity"), "43%");
    applyAppearance("system", true, appearance);
    assert.equal(document.documentElement.dataset.theme, "dark");
    assert.equal(properties.get("--blue"), "#FB7152");
    assert.equal(properties.get("--shell-bg"), "#161312");
  });

  await t.test("default accent stays white on every platform, window and color mode", async () => {
    const { colorThemes } = await import("../data/colors.ts");
    const classic = colorThemes.find((palette) => palette.id === "classic");
    const appearance = { ...useSettingsStore.getState().appearance, ...classic, colorTheme: classic.id };
    for (const platform of ["windows", "macos"]) {
      for (const nativeGlass of ["false", "true"]) {
        const properties = new Map();
        document.documentElement = {
          dataset: { platform, nativeGlass },
          style: { setProperty: (key, value) => properties.set(key, value) },
        };
        for (const theme of ["light", "dark", "system"]) {
          for (const systemDark of [false, true]) {
            applyAppearance(theme, systemDark, appearance);
            assert.equal(properties.get("--on-accent"), "#FFFFFF");
            assert.equal(properties.get("--blue"), classic.lightAccent);
          }
        }
        applyAppearance("light", false, { ...appearance, lightAccent: "#FFFF00" });
        assert.equal(properties.get("--on-accent"), "#000000");
        applyAppearance("light", false, appearance);
        assert.equal(properties.get("--on-accent"), "#FFFFFF");
      }
    }
  });

  await t.test("every color theme and appearance control has bilingual labels", async () => {
    const { colorThemes } = await import("../data/colors.ts");
    const { translator } = await import("../data/i18n.ts");
    for (const language of ["zh_CN", "en_US"]) {
      const { t } = translator(language);
      for (const palette of colorThemes) {
        for (const key of [`colorTheme.${palette.id}`, `colorTheme.${palette.id}.desc`]) assert.notEqual(t(key), key);
      }
      for (const key of ["appearance.colorTheme", "appearance.colorTheme.desc", "appearance.default", "appearance.resetPalette", "appearance.livePreview", "appearance.openFailed", "appearance.glassOpacity.reduced"]) assert.notEqual(t(key), key);
    }
  });

  await t.test("Reduce Transparency overrides the glass control without overwriting saved opacity", async () => {
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const source = await readFile(new URL("../components/AppearancePanel.tsx", import.meta.url), "utf8");
    let panel = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    for (const name of ["react", "react/jsx-runtime", "@tauri-apps/api/core", "../data/colors", "../data/i18n"]) {
      const url = name.startsWith(".") ? new URL(`${name}.ts`, import.meta.url).href : import.meta.resolve(name);
      panel = panel.replaceAll(`"${name}"`, JSON.stringify(url));
    }
    panel = panel.replace('"../stores/settingsStore"', JSON.stringify(storeUrl))
      .replace('"./StorageNotice"', '"data:text/javascript,export const StorageNotice = () => null"');
    const { AppearancePanel } = await import(`data:text/javascript;base64,${Buffer.from(panel).toString("base64")}`);
    const render = (platform, nativeGlass, reduce) => {
      document.documentElement.dataset = { platform, nativeGlass: String(nativeGlass) };
      window.matchMedia = (query) => ({ matches: reduce && query === "(prefers-reduced-transparency: reduce)" });
      return renderToStaticMarkup(createElement(AppearancePanel, { dark: false, onClose() {} }));
    };
    const before = saved().appearance.glassOpacity;
    const regular = render("macos", true, false);
    assert.match(regular, /id="glass-opacity"/);
    assert.doesNotMatch(regular, /id="glass-opacity"[^>]*disabled/);
    const reduced = render("macos", true, true);
    assert.match(reduced, /id="glass-opacity"[^>]*disabled/);
    assert.match(reduced, /<output[^>]*>100%<\/output>/);
    assert.match(reduced, /降低透明度|Reduce Transparency/);
    assert.equal(render("macos", true, false), regular);
    assert.equal(saved().appearance.glassOpacity, before);
    for (const platform of ["macos", "windows"]) assert.doesNotMatch(render(platform, false, true), /id="glass-opacity"/);
  });

  await t.test("daily return setting persists, synchronizes and defaults on for old settings", () => {
    useSettingsStore.getState().setCalendarPref("returnToTodayOnFirstOpen", false);
    assert.equal(saved().calendar.returnToTodayOnFirstOpen, false);
    window.dispatchEvent(new Event("focus"));
    assert.equal(useSettingsStore.getState().calendar.returnToTodayOnFirstOpen, false);
    save({ ...saved(), calendar: { ...saved().calendar, returnToTodayOnFirstOpen: true } });
    storageEvent("calendar-settings");
    assert.equal(useSettingsStore.getState().calendar.returnToTodayOnFirstOpen, true);
    const { returnToTodayOnFirstOpen, ...legacyCalendar } = saved().calendar;
    for (const value of [legacyCalendar, { ...legacyCalendar, returnToTodayOnFirstOpen: "false" }]) {
      save({ ...saved(), calendar: value });
      storageEvent("calendar-settings");
      assert.equal(useSettingsStore.getState().calendar.returnToTodayOnFirstOpen, true);
    }
  });

  await t.test("weather units and optional header persist and synchronize without redundant updates", () => {
    assert.deepEqual(useSettingsStore.getState().weather, { temperatureUnit: "celsius", showInHeader: false });
    useSettingsStore.getState().setWeatherPref("temperatureUnit", "fahrenheit");
    useSettingsStore.getState().setWeatherPref("showInHeader", true);
    assert.deepEqual(saved().weather, { temperatureUnit: "fahrenheit", showInHeader: true });
    const before = useSettingsStore.getState();
    const count = notifications;
    window.dispatchEvent(new Event("focus"));
    assert.equal(notifications, count);
    save({ ...saved(), weather: { temperatureUnit: "celsius", showInHeader: false } });
    storageEvent("calendar-settings");
    const after = useSettingsStore.getState();
    assert.deepEqual(after.weather, { temperatureUnit: "celsius", showInHeader: false });
    for (const key of ["calendar", "appearance", "modules", "setWeatherPref"]) assert.equal(after[key], before[key]);
    assert.equal(notifications, count + 1);
    save({ ...saved(), weather: { temperatureUnit: "fahrenheit", showInHeader: true } });
    document.hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(useSettingsStore.getState(), after);
    document.hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(useSettingsStore.getState().weather.showInHeader, true);
    const { weather, ...legacy } = saved();
    save(legacy);
    window.dispatchEvent(new Event("focus"));
    assert.deepEqual(useSettingsStore.getState().weather, { temperatureUnit: "celsius", showInHeader: false });
  });

  await t.test("market pin persists, synchronizes and defaults off for old or malformed preferences", () => {
    assert.equal(useSettingsStore.getState().marketPinned, false);
    useSettingsStore.getState().setMarketPinned(true);
    assert.equal(saved().marketPinned, true);
    const before = useSettingsStore.getState();
    const count = notifications;
    window.dispatchEvent(new Event("focus"));
    assert.equal(useSettingsStore.getState(), before);
    assert.equal(notifications, count);
    save({ ...saved(), marketPinned: false });
    storageEvent("calendar-settings");
    assert.equal(useSettingsStore.getState().marketPinned, false);
    assert.equal(useSettingsStore.getState().calendar, before.calendar);
    assert.equal(useSettingsStore.getState().modules, before.modules);
    save({ ...saved(), marketPinned: true });
    document.hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(useSettingsStore.getState().marketPinned, false);
    document.hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(useSettingsStore.getState().marketPinned, true);
    const { marketPinned, ...legacy } = saved();
    for (const data of [legacy, { ...legacy, marketPinned: "true" }, { ...legacy, marketPinned: 1 }]) {
      save(data);
      storageEvent("calendar-settings");
      assert.equal(useSettingsStore.getState().marketPinned, false);
    }
    const originalWrite = localStorage.setItem;
    localStorage.setItem = () => { throw new Error("pin storage failed"); };
    try {
      useSettingsStore.getState().setMarketPinned(true);
      assert.equal(useSettingsStore.getState().marketPinned, false);
      assert.match(useSettingsStore.getState().persistenceError, /pin storage failed/);
    } finally { localStorage.setItem = originalWrite; }
    useSettingsStore.getState().retryPersistence();
    assert.equal(useSettingsStore.getState().marketPinned, true);
    assert.equal(saved().marketPinned, true);
    useSettingsStore.getState().setMarketPinned(false);
  });

  await t.test("daily return control has bilingual labels", async () => {
    const { translator } = await import("../data/i18n.ts");
    for (const language of ["zh_CN", "en_US"]) {
      const { t } = translator(language);
      for (const key of ["calendar.returnToTodayOnFirstOpen", "calendar.returnToTodayOnFirstOpenHint"]) {
        assert.notEqual(t(key), key);
      }
    }
  });

  await t.test("failed writes keep preferences unchanged and retry the edit against latest storage", () => {
    const before = useSettingsStore.getState();
    const oldSetItem = localStorage.setItem;
    localStorage.setItem = () => { throw new Error("quota exceeded"); };
    try {
      useSettingsStore.getState().setTheme(before.theme === "light" ? "dark" : "light");
      const failed = useSettingsStore.getState();
      assert.equal(failed.theme, before.theme);
      assert.match(failed.persistenceError, /quota exceeded/);
      window.dispatchEvent(new Event("focus"));
      assert.equal(useSettingsStore.getState().theme, before.theme);
      assert.match(useSettingsStore.getState().persistenceError, /quota exceeded/);
    } finally { localStorage.setItem = oldSetItem; }
    save({ ...saved(), language: "zh_CN" });
    useSettingsStore.getState().retryPersistence();
    assert.equal(useSettingsStore.getState().theme, before.theme === "light" ? "dark" : "light");
    assert.equal(saved().language, "zh_CN");
    assert.equal(useSettingsStore.getState().persistenceError, null);
  });

  await t.test("unavailable or malformed storage is not replaced by defaults on focus or save", () => {
    const before = useSettingsStore.getState();
    const oldGetItem = localStorage.getItem;
    localStorage.getItem = () => { throw new Error("storage denied"); };
    try {
      window.dispatchEvent(new Event("focus"));
      useSettingsStore.getState().setLanguage("en_US");
      assert.equal(useSettingsStore.getState().theme, before.theme);
      assert.equal(useSettingsStore.getState().language, before.language);
      assert.match(useSettingsStore.getState().persistenceError, /storage denied/);
    } finally { localStorage.getItem = oldGetItem; }
    const previous = storage.get("calendar-settings");
    storage.set("calendar-settings", "{broken");
    useSettingsStore.getState().setTheme("system");
    assert.equal(storage.get("calendar-settings"), "{broken");
    assert.equal(useSettingsStore.getState().theme, before.theme);
    storage.set("calendar-settings", previous);
    useSettingsStore.getState().retryPersistence();
    assert.equal(useSettingsStore.getState().theme, "system");
    assert.equal(useSettingsStore.getState().persistenceError, null);
  });

  await t.test("independent stores preserve other window edits before storage events arrive", async () => {
    const { useSettingsStore: second } = await import(`data:text/javascript;base64,${Buffer.from(`${compiled}\n// independent webview`).toString("base64")}`);
    useSettingsStore.getState().setLanguage("en_US");
    second.getState().setCalendarPref("showWeekNumbers", true);
    assert.equal(saved().language, "en_US");
    assert.equal(saved().calendar.showWeekNumbers, true);
    useSettingsStore.getState().setCalendarPref("showLunar", false);
    assert.equal(saved().calendar.showWeekNumbers, true);
    assert.equal(saved().calendar.showLunar, false);
    storageEvent("calendar-settings");
    assert.equal(second.getState().calendar.showLunar, false);
    assert.equal(second.getState().language, "en_US");
  });

  await t.test("invalid top-level JSON never resets live settings or overwrites saved bytes", () => {
    const original = storage.get("calendar-settings");
    const before = useSettingsStore.getState();
    for (const raw of ["", "[]", "42", '"broken"', "null", "true"]) {
      storage.set("calendar-settings", raw);
      window.dispatchEvent(new Event("focus"));
      useSettingsStore.getState().setTheme(before.theme === "dark" ? "light" : "dark");
      assert.equal(useSettingsStore.getState().theme, before.theme);
      assert.equal(useSettingsStore.getState().modules, before.modules);
      assert.ok(useSettingsStore.getState().persistenceError);
      assert.equal(storage.get("calendar-settings"), raw);
    }
    storage.set("calendar-settings", original);
    useSettingsStore.getState().retryPersistence();
    assert.equal(useSettingsStore.getState().persistenceError, null);
  });
});
