import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import { createUpdateController } from "./updateController.ts";

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const result = (version = "0.2.0") => ({ currentVersion: "0.1.9", hasRelease: true, release: { version, url: "https://example.invalid/release" } });

function setup(overrides = {}) {
  const preferences = { network: true, includeBeta: false, autoCheck: true };
  const states = [];
  const checks = [];
  const installs = [];
  const controller = createUpdateController({
    preferences: () => preferences,
    synchronize: async () => {},
    ignored: () => null,
    saveIgnored: () => {},
    offlineMessage: () => "offline",
    api: {
      check: async (beta) => { checks.push(beta); return result(); },
      install: async (...args) => { installs.push(args); },
      cancel: async () => {},
    },
    ...overrides,
    publish: (state) => states.push(state),
  });
  return { controller, preferences, checks, installs, states, state: () => states.at(-1) };
}

test("a previously registered update callback reads the current beta preference", async () => {
  const { controller, preferences, checks, installs } = setup();
  const nativeMenuCallback = controller.check;
  await nativeMenuCallback();
  preferences.includeBeta = true;
  controller.preferencesChanged();
  await nativeMenuCallback();
  await controller.install();
  assert.deepEqual(checks, [false, true]);
  assert.deepEqual(installs, [["0.2.0", true]]);
});

test("only the latest check can publish, including a late automatic check", async () => {
  const first = deferred();
  const second = deferred();
  let calls = 0;
  const { controller, state } = setup({ api: { check: () => (++calls === 1 ? first.promise : second.promise) } });
  const automatic = controller.check(true);
  await new Promise(setImmediate);
  const manual = controller.check();
  await new Promise(setImmediate);
  second.resolve(result("0.3.0"));
  await manual;
  first.resolve(result("0.2.0"));
  await automatic;
  assert.equal(state().release.version, "0.3.0");
});

test("preference changes invalidate results already in flight", async () => {
  const pending = deferred();
  const { controller, preferences, state } = setup({ api: { check: () => pending.promise } });
  const request = controller.check();
  await new Promise(setImmediate);
  preferences.includeBeta = true;
  controller.preferencesChanged();
  pending.resolve(result());
  await request;
  assert.equal(state().status, "idle");
  assert.equal(state().release, null);
});

test("network disabled during synchronization does not start a check", async () => {
  const sync = deferred();
  const { controller, preferences, checks } = setup({ synchronize: () => sync.promise });
  const request = controller.check();
  preferences.network = false;
  controller.preferencesChanged();
  sync.resolve();
  await request;
  assert.deepEqual(checks, []);
});

test("automatic checking tolerates unavailable preference storage", async () => {
  const { controller, state } = setup({ ignored: () => { throw new Error("storage unavailable"); } });
  await controller.check(true);
  assert.equal(state().status, "available");
});

test("ignoring a release surfaces failed persistence instead of closing as successful", async () => {
  const { controller, state } = setup({ saveIgnored: () => { throw new Error("quota"); } });
  await controller.check();
  assert.equal(controller.ignore(), false);
  assert.equal(state().status, "error");
  assert.match(state().error, /quota/);
});

test("ignoring a release clears the update badge only after saving", async () => {
  let saved;
  const { controller, state } = setup({ saveIgnored: (version) => { saved = version; } });
  await controller.check();
  assert.equal(controller.ignore(), true);
  assert.equal(saved, "0.2.0");
  assert.equal(state().status, "idle");
  assert.equal(state().release, null);
});

test("cancelling before native installation starts never invokes the installer", async () => {
  let sync = Promise.resolve();
  const { controller, installs, state } = setup({ synchronize: () => sync });
  await controller.check();
  const pending = deferred();
  sync = pending.promise;
  const install = controller.install();
  await controller.cancel();
  assert.equal(state().cancelling, true);
  pending.resolve();
  await install;
  assert.deepEqual(installs, []);
  assert.equal(state().status, "available");
  assert.equal(state().cancelling, false);
});

test("installation is single-flight and cancellation restores an available release", async () => {
  const pending = deferred();
  let installs = 0;
  let cancellations = 0;
  const { controller, state } = setup({ api: {
    check: async () => result(),
    install: async () => { installs++; await pending.promise; },
    cancel: async () => { cancellations++; pending.reject("cancelled: download"); },
  } });
  await controller.check();
  const installation = controller.install();
  await new Promise(setImmediate);
  await controller.install();
  await controller.check();
  assert.equal(installs, 1);
  controller.progress({ version: "0.9.0", phase: "downloading", downloaded: 100, total: 200 });
  assert.equal(state().progress.downloaded, 0);
  controller.progress({ version: "0.2.0", phase: "downloading", downloaded: 100, total: 200 });
  assert.equal(state().progress.downloaded, 100);
  await controller.cancel();
  await installation;
  assert.equal(cancellations, 1);
  assert.equal(state().status, "available");
  assert.equal(state().error, "");
});

test("installation handoff cannot be cancelled or regressed by a late progress event", async () => {
  let cancellations = 0;
  const { controller, state } = setup({ api: { check: async () => result(), install: async () => {}, cancel: async () => { cancellations++; } } });
  await controller.check();
  await controller.install();
  controller.progress({ version: "0.2.0", phase: "installing", downloaded: 200, total: 200 });
  controller.progress({ version: "0.2.0", phase: "downloading", downloaded: 100, total: 200 });
  await controller.cancel();
  assert.equal(cancellations, 0);
  assert.equal(state().progress.phase, "installing");
});

test("cancellation waits for native command acknowledgement rather than racing slot creation", async () => {
  const pending = deferred();
  let cancellations = 0;
  const { controller, state } = setup({ api: {
    check: async () => result(), install: () => pending.promise,
    cancel: async () => { cancellations++; pending.reject("cancelled: download"); },
  } });
  await controller.check();
  const installation = controller.install();
  await new Promise(setImmediate);
  await controller.cancel();
  assert.equal(cancellations, 0);
  assert.equal(state().cancelling, true);
  controller.progress({ version: "0.2.0", phase: "checking", downloaded: 0, total: null });
  await installation;
  assert.equal(cancellations, 1);
  assert.equal(state().status, "available");
});

test("errors are visible and disposal prevents late publication", async () => {
  const failed = setup({ api: { check: async () => { throw new Error("unavailable"); } } });
  await failed.controller.check();
  assert.equal(failed.state().status, "error");
  assert.match(failed.state().error, /unavailable/);
  const pending = deferred();
  const { controller, states } = setup({ api: { check: () => pending.promise } });
  const request = controller.check();
  await new Promise(setImmediate);
  controller.dispose();
  const count = states.length;
  pending.resolve(result());
  await request;
  assert.equal(states.length, count);
});

test("update IPC arguments, cancellation registration and bilingual progress UI agree", async () => {
  const source = await readFile(new URL("./ipc.ts", import.meta.url), "utf8");
  const mock = `data:text/javascript;base64,${Buffer.from('export const calls = []; export const invoke = async (name, args) => { calls.push({name, args}); };').toString("base64")}`;
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
    .replace('"@tauri-apps/api/core"', JSON.stringify(mock));
  const { updateApi } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
  await updateApi.check(true);
  await updateApi.install("0.2.0-beta.1", true);
  await updateApi.cancel();
  assert.deepEqual((await import(mock)).calls, [
    { name: "check_for_updates", args: { includeBeta: true } },
    { name: "install_update", args: { version: "0.2.0-beta.1", includeBeta: true } },
    { name: "cancel_update", args: undefined },
  ]);
  const native = await readFile(new URL("../../src-tauri/src/lib.rs", import.meta.url), "utf8");
  assert.match(native, /commands::update::cancel_update,/);
  assert.match(native, /app\.manage\(commands::update::UpdateRuntime::default\(\)\)/);
  const { translator } = await import("../data/i18n.ts");
  for (const lang of ["zh_CN", "en_US"]) {
    for (const key of ["update.cancel", "update.cancelling", "update.applying", "update.downloadProgress"]) {
      assert.notEqual(translator(lang).t(key), key);
    }
  }
});
