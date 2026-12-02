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
    export const useSettingsStore = { getState: () => preferences };
    export let syncCount = 0;
    export let onSync = () => {};
    export const setOnSync = (next) => { onSync = next; };
    export const syncRuntimePreferences = async () => { syncCount++; await onSync(); };
  `);
  const ipcUrl = dataModule(`
    export let calls = 0;
    export let result = { stale: false, data: { fetched_at: Date.now() / 1000 } };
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
  await store.loadWeather();
  await new Promise(setImmediate);
  assert.equal(ipc.calls, 1);
  resolve();
  await first;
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
