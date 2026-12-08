import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

test("non-key native detail shows refresh its date and late StrictMode subscriptions clean up exactly once", async (t) => {
  const originals = new Map(["window", "document"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const timers = new Map();
  let timerId = 0;
  Object.assign(globalThis, {
    document: Object.assign(new EventTarget(), { hidden: true }),
    window: Object.assign(new EventTarget(), {
      __TAURI_INTERNALS__: {},
      setTimeout: (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; },
      clearTimeout: (id) => timers.delete(id),
    }),
  });
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 8, 23, 0).getTime() });
  t.after(() => {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const url = (text) => `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`;
  const reactUrl = url(`
    export const effects = [], values = [];
    export const useEffect = (effect) => effects.push(effect);
    export const useState = (initial) => {
      const index = values.length;
      values.push(typeof initial === 'function' ? initial() : initial);
      return [values[index], (next) => { values[index] = next; }];
    };
  `);
  const nativeUrl = url(`
    export const subscriptions = [];
    export let visible = false;
    export const show = (value) => { visible = value; };
    const subscribe = (name, callback) => new Promise((resolve) => {
      const item = { name, callback, disposals: 0, finish: () => resolve(() => { item.disposals++; }) };
      subscriptions.push(item);
    });
    export const getCurrentWindow = () => ({ label: 'detail', isVisible: async () => visible,
      onFocusChanged: (callback) => subscribe('focus', callback), listen: subscribe });
  `);
  const source = await readFile(new URL("../hooks/useVisibleDate.ts", import.meta.url), "utf8");
  let compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const [name, path] of [["react", reactUrl], ["@tauri-apps/api/window", nativeUrl], ["../services/visibleClock", new URL("./visibleClock.ts", import.meta.url).href]]) {
    compiled = compiled.replaceAll(`"${name}"`, JSON.stringify(path));
  }
  const { useVisibleClock } = await import(url(compiled));
  const { effects, values } = await import(reactUrl);
  const native = await import(nativeUrl);
  const flush = () => new Promise(setImmediate);
  useVisibleClock("day");
  const firstCleanup = effects[0]();
  firstCleanup();
  const secondCleanup = effects[0]();
  for (const subscription of native.subscriptions) subscription.finish();
  await flush();
  assert.deepEqual(native.subscriptions.map((item) => item.disposals), [1, 1, 1, 0, 0, 0]);
  assert.equal(timers.size, 0);

  const today = new Date(2026, 11, 9, 9, 0).getTime();
  t.mock.timers.setTime(today);
  native.show(true);
  // No focus event or document visibility change occurs for the non-key child.
  native.subscriptions.findLast((item) => item.name === "detail-date-changed").callback();
  await flush();
  assert.equal(document.hidden, true);
  assert.equal(values[0].getTime(), today);
  assert.equal(values[1], true);
  assert.equal(timers.size, 1);
  secondCleanup();
  assert.equal(timers.size, 0);
  assert.ok(native.subscriptions.every((item) => item.disposals === 1));
  t.mock.timers.setTime(today + 86400000);
  for (const subscription of native.subscriptions) subscription.callback();
  await flush();
  assert.equal(values[0].getTime(), today);
});
