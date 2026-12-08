import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import ts from "typescript";

test("native preference synchronization is serialized, coalesces newer values, and retries errors", async (t) => {
  const originals = new Map(["window", "document", "localStorage"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const storage = new Map();
  Object.assign(globalThis, {
    window: Object.assign(new EventTarget(), { __TAURI_INTERNALS__: {} }),
    document: Object.assign(new EventTarget(), { hidden: false }),
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
  });
  t.after(() => {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const dataUrl = (source) => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
  const ipcUrl = dataUrl(`
    export const pending = [];
    export const invoke = async (name, args) => new Promise((resolve, reject) => pending.push({ name, args, resolve, reject }));
  `);
  const source = await readFile(new URL("../stores/settingsStore.ts", import.meta.url), "utf8");
  let compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const specifier of ["zustand", "zustand/vanilla/shallow", "@tauri-apps/api/core", "../data/colors", "../data/i18n", "../services/modulePreferences", "../services/weatherPresentation"]) {
    const resolved = specifier === "@tauri-apps/api/core" ? ipcUrl : specifier.startsWith(".")
      ? new URL(`${specifier}.ts`, import.meta.url).href : import.meta.resolve(specifier);
    compiled = compiled.replaceAll(`"${specifier}"`, JSON.stringify(resolved));
  }
  const { useSettingsStore, syncRuntimePreferences } = await import(dataUrl(compiled));
  const { pending } = await import(ipcUrl);
  const first = syncRuntimePreferences();
  await new Promise(setImmediate);
  useSettingsStore.getState().setModulePref("network", true);
  useSettingsStore.getState().setModulePref("weather", true);
  assert.equal(syncRuntimePreferences(), first);
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0].args, { weatherEnabled: false, networkEnabled: false });
  pending[0].resolve();
  await new Promise(setImmediate);
  assert.equal(pending.length, 2);
  assert.deepEqual(pending[1].args, { weatherEnabled: true, networkEnabled: true });
  pending[1].resolve();
  await first;
  assert.equal(useSettingsStore.getState().runtimeError, null);
  const failed = syncRuntimePreferences();
  await new Promise(setImmediate);
  pending[2].reject(new Error("disk full"));
  await assert.rejects(failed, /disk full/);
  assert.match(useSettingsStore.getState().runtimeError, /disk full/);
  const retry = syncRuntimePreferences();
  await new Promise(setImmediate);
  assert.equal(pending.length, 4);
  pending[3].resolve();
  await retry;
  assert.equal(useSettingsStore.getState().runtimeError, null);

  const settled = syncRuntimePreferences();
  await new Promise(setImmediate);
  pending[4].resolve();
  // An edit queued behind completion must not be swallowed by an old finally.
  queueMicrotask(() => useSettingsStore.getState().setModulePref("weather", false));
  await new Promise(setImmediate);
  assert.equal(pending.length, 6);
  assert.deepEqual(pending[5].args, { weatherEnabled: false, networkEnabled: true });
  const last = syncRuntimePreferences();
  pending[5].resolve();
  await Promise.all([settled, last]);
});
