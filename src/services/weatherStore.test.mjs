import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

test("weather loading deduplicates surfaces, honors hidden/module controls and reads offline cache", async (t) => {
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const document = { hidden: false };
  globalThis.document = document;
  t.after(() => {
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
    else delete globalThis.document;
  });
  const dataModule = (source) => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
  const preferencesUrl = dataModule(`
    export const preferences = { modules: { weather: true, network: true }, language: "en_US" };
    export const useSettingsStore = { getState: () => preferences, subscribe: () => () => {} };
    export let syncCount = 0;
    export let onSync = () => {};
    export const setOnSync = (next) => { onSync = next; };
    export const syncRuntimePreferences = async () => { syncCount++; await onSync(); };
  `);
  const ipcUrl = dataModule(`
    export let calls = 0;
    export let result = { stale: false, generation: 0, language: 'en', location: null, data: { fetched_at: Date.now() / 1000 } };
    export let pending;
    export const setPending = (next) => { pending = next; };
    export const weatherApi = { get: async () => { calls++; if (pending) await pending; return result; }, clearCache: async () => {} };
    export const locationApi = { setManual: async () => ({}), clear: async () => {} };
    export const worldTimeApi = {};
  `);
  const source = await readFile(new URL("../stores/infoStore.ts", import.meta.url), "utf8");
  let compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  for (const [specifier, url] of [
    ["zustand", import.meta.resolve("zustand")],
    ["@tauri-apps/api/window", dataModule('export const getCurrentWindow = () => ({ isVisible: async () => window.nativeVisible });')],
    ["../services/ipc", ipcUrl],
    ["./settingsStore", preferencesUrl],
    ["../data/i18n", dataModule('export const resolveLanguage = (value) => value;')],
  ]) compiled = compiled.replaceAll(`"${specifier}"`, JSON.stringify(url));
  const { useInfoStore } = await import(dataModule(compiled));
  const ipc = await import(ipcUrl);
  const settings = await import(preferencesUrl);
  const store = useInfoStore.getState();

  document.hidden = true;
  await store.loadWeather();
  assert.equal(ipc.calls, 0);
  assert.equal(settings.syncCount, 0);
  document.hidden = false;
  settings.preferences.modules.weather = false;
  await store.loadWeather();
  assert.equal(ipc.calls, 0);

  settings.preferences.modules.weather = true;
  let resolve;
  ipc.setPending(new Promise((done) => { resolve = done; }));
  const first = store.loadWeather();
  const concurrent = store.loadWeather();
  await new Promise(setImmediate);
  assert.equal(ipc.calls, 1);
  resolve();
  await Promise.all([first, concurrent]);
  assert.equal(useInfoStore.getState().weather, ipc.result);
  await store.loadWeather();
  assert.equal(ipc.calls, 1);
  ipc.setPending(undefined);
  await store.loadWeather(true);
  assert.equal(ipc.calls, 2);

  // Offline still calls the governed native cache API, not a frontend network API.
  settings.preferences.modules.network = false;
  await store.loadWeather();
  assert.equal(ipc.calls, 3);
  assert.equal(useInfoStore.getState().loadingWeather, false);

  // AppKit can show its non-key child without clearing WKWebView's hidden flag.
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  globalThis.window = { __TAURI_INTERNALS__: {}, nativeVisible: true };
  t.after(() => {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else delete globalThis.window;
  });
  document.hidden = true;
  await store.loadWeather(true);
  assert.equal(ipc.calls, 4);
  window.nativeVisible = false;
  document.hidden = false;
  await store.loadWeather(true);
  assert.equal(ipc.calls, 4);
  delete globalThis.window;

  settings.setOnSync(() => { document.hidden = true; });
  await store.loadWeather(true);
  assert.equal(ipc.calls, 4);
  assert.equal(useInfoStore.getState().loadingWeather, false);
});

let fixtureId = 0;
async function fixture(t, count = 1) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  globalThis.document = { hidden: false };
  t.after(() => { if (original) Object.defineProperty(globalThis, "document", original); else delete globalThis.document; });
  const moduleUrl = (text) => `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`;
  const id = ++fixtureId;
  const settingsUrl = moduleUrl(`
    // settings ${id}
    let settings = { modules: { weather: true, network: true }, language: 'en_US' };
    const listeners = new Set();
    export const useSettingsStore = { getState: () => settings, subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } };
    export const change = (patch) => { const previous = settings; settings = { ...settings, ...patch, modules: { ...settings.modules, ...patch.modules } }; for (const listener of listeners) listener(settings, previous); };
    export const syncRuntimePreferences = async () => {};
  `);
  const ipcUrl = moduleUrl(`
    // ipc ${id}
    export const requests = [];
    export let failure;
    export const fail = (value) => { failure = value; };
    export const locationApi = { setManual: async (latitude, longitude, label) => { if (failure) throw failure; return { latitude, longitude, label, source:'manual' }; }, clear: async () => { if (failure) throw failure; } };
    export const weatherApi = { get: (language, force) => new Promise((resolve, reject) => requests.push({ language, force, resolve, reject })), clearCache: async () => { if (failure) throw failure; } };
    export const worldTimeApi = {};
  `);
  const source = await readFile(new URL("../stores/infoStore.ts", import.meta.url), "utf8");
  let compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const [specifier, url] of [
    ["zustand", import.meta.resolve("zustand")],
    ["@tauri-apps/api/window", moduleUrl('export const getCurrentWindow = () => ({ isVisible: async () => true });')],
    ["../services/ipc", ipcUrl], ["./settingsStore", settingsUrl],
    ["../data/i18n", moduleUrl('export const resolveLanguage = (value) => value;')],
  ]) compiled = compiled.replaceAll(`"${specifier}"`, JSON.stringify(url));
  const stores = [];
  for (let i = 0; i < count; i++) stores.push((await import(moduleUrl(`${compiled}\n// instance ${id}-${i}`))).useInfoStore);
  return { stores, ...await import(ipcUrl), ...await import(settingsUrl) };
}
const flush = () => new Promise(setImmediate);
const report = (generation, label, language = "en", fetched_at = 100) => ({
  generation, language, from_cache: false, stale: false,
  location: { latitude: 30, longitude: 120, label, source: "manual" },
  data: { location_label: label, fetched_at },
});

test("changing a city queues the newest weather instead of swallowing it behind the previous load", async (t) => {
  const { stores: [store], requests } = await fixture(t);
  const first = store.getState().loadWeather();
  await flush();
  await store.getState().setManualLocation(30, 120, "City B");
  // The mutation reply may arrive before its event; queued old events are not authoritative.
  store.getState().applyWeather(report(0, "Late old city"));
  assert.equal(store.getState().weather, null);
  assert.equal(requests.length, 1);
  requests[0].reject(new Error("old fetch cancelled"));
  await flush();
  assert.equal(requests.length, 2);
  assert.equal(store.getState().weatherError, null);
  requests[1].resolve(report(1, "City B"));
  await first;
  assert.equal(store.getState().weather.data.location_label, "City B");
  assert.equal(store.getState().loadingWeather, false);
});

test("invalidations reach independent stores and reject late reports and duplicate old events", async (t) => {
  const { stores: [main, detail], requests } = await fixture(t, 2);
  main.getState().applyWeather(report(0, "Old"));
  detail.getState().applyWeather(report(0, "Old"));
  const event = { generation: 1, location: report(1, "New").location };
  for (const store of [main, detail]) {
    store.getState().invalidateWeather(event);
    assert.equal(store.getState().weather, null);
    store.getState().applyWeather(report(0, "Late old"));
    assert.equal(store.getState().weather, null);
  }
  await flush();
  assert.equal(requests.length, 2);
  const pending = [main.getState().loadWeather(), detail.getState().loadWeather()];
  for (const request of requests) request.resolve(report(1, "New"));
  await Promise.all(pending);
  for (const store of [main, detail]) {
    store.getState().invalidateWeather(event);
    store.getState().invalidateWeather({ generation: 0, location: null });
    assert.equal(store.getState().weather.data.location_label, "New");
    store.getState().applyWeather(report(1, "Older timestamp", "en", 90));
    assert.equal(store.getState().weather.data.location_label, "New");
  }
});

test("language and network changes supersede active requests and events", async (t) => {
  const { stores: [store], requests, change } = await fixture(t);
  const pending = store.getState().loadWeather();
  await flush();
  change({ language: "zh_CN" });
  requests[0].resolve(report(0, "English"));
  await flush();
  assert.equal(requests[1].language, "zh");
  assert.equal(store.getState().weather, null);
  requests[1].resolve(report(0, "Chinese", "zh"));
  await pending;
  change({ modules: { network: false } });
  assert.equal(store.getState().weather.stale, true);
  store.getState().applyWeather(report(0, "English", "en"));
  assert.equal(store.getState().weather.data.location_label, "Chinese");
  store.getState().applyWeather(report(0, "Chinese", "zh", 101));
  assert.equal(store.getState().weather.stale, true);
  change({ modules: { weather: false } });
  store.getState().applyWeather(report(1, "Hidden", "zh", 102));
  assert.equal(store.getState().weather, null);
});

test("failed mutations preserve the last valid location and weather and allow retry", async (t) => {
  const { stores: [store], requests, fail } = await fixture(t);
  const previous = report(0, "Previous");
  store.getState().applyWeather(previous);
  fail(new Error("disk full"));
  await assert.rejects(store.getState().setManualLocation(1, 2, "Unsaved"), /disk full/);
  assert.equal(store.getState().location.label, "Previous");
  assert.equal(store.getState().weather, previous);
  await flush();
  const reloaded = store.getState().loadWeather();
  requests[0].resolve(previous);
  await reloaded;
  fail(undefined);
  await store.getState().setManualLocation(30, 120, "Saved");
  await flush();
  const saved = store.getState().loadWeather();
  requests[1].resolve(report(1, "Saved"));
  await saved;
  assert.equal(store.getState().location.label, "Saved");
});

test("hidden invalidations clear stale data without fetching until the panel is visible", async (t) => {
  const { stores: [store], requests } = await fixture(t);
  store.getState().applyWeather(report(0, "Old"));
  document.hidden = true;
  store.getState().invalidateWeather({ generation: 1, location: null });
  await flush();
  assert.equal(requests.length, 0);
  assert.equal(store.getState().weather, null);
  document.hidden = false;
  const pending = store.getState().loadWeather();
  await flush();
  requests[0].resolve(report(1, "Shown"));
  await pending;
  assert.equal(store.getState().weather.data.location_label, "Shown");
});

test("a confirmed cache response in the old language remains usable offline without accepting old-language events", async (t) => {
  const { stores: [store], requests, change } = await fixture(t);
  change({ language: "zh_CN", modules: { network: false } });
  const pending = store.getState().loadWeather();
  await flush();
  requests[0].resolve({ ...report(0, "Old English cache"), from_cache: true });
  await pending;
  assert.equal(store.getState().weather.data.location_label, "Old English cache");
  assert.equal(store.getState().weather.stale, true);
  store.getState().applyWeather(report(0, "Late English event", "en", 101));
  assert.equal(store.getState().weather.data.location_label, "Old English cache");
  change({ modules: { network: true } });
  store.getState().applyWeather(report(0, "Current Chinese", "zh", 102));
  store.getState().applyWeather({ ...report(0, "Old English cache", "en", 103), from_cache: true }, true);
  assert.equal(store.getState().weather.data.location_label, "Current Chinese");
});
