import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { translator } from "../data/i18n.ts";
import { recordGlobalShortcut, displayGlobalShortcut, globalShortcutErrorKey } from "./globalShortcut.ts";

function key(code, modifiers = {}) {
  return { code, key: code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, repeat: false, isComposing: false, getModifierState: () => false, ...modifiers };
}

test("records physical Windows/macOS letter, digit and function combinations", () => {
  assert.deepEqual(recordGlobalShortcut(key("KeyD", { ctrlKey: true, shiftKey: true })), { shortcut: "Control+Shift+KeyD" });
  assert.deepEqual(recordGlobalShortcut(key("KeyK", { metaKey: true, shiftKey: true })), { shortcut: "Shift+Super+KeyK" });
  assert.deepEqual(recordGlobalShortcut(key("Digit1", { ctrlKey: true, shiftKey: true })), { shortcut: "Control+Shift+Digit1" });
  assert.deepEqual(recordGlobalShortcut(key("F8", { altKey: true })), { shortcut: "Alt+F8" });
  assert.deepEqual(recordGlobalShortcut(key("KeyK", { ctrlKey: true, altKey: true })), { shortcut: "Control+Alt+KeyK" });
  assert.deepEqual(recordGlobalShortcut(key("Digit2", { ctrlKey: true, altKey: true })), { shortcut: "Control+Alt+Digit2" });
});

test("rejects unsafe bare, typing, AltGr and OS quit combinations", () => {
  for (const event of [key("KeyD"), key("KeyD", { shiftKey: true }), key("KeyC", { ctrlKey: true }), key("KeyE", { ctrlKey: true, altKey: true, getModifierState: () => true }), key("F4", { altKey: true }), key("KeyQ", { metaKey: true, shiftKey: true }), key("Escape", { ctrlKey: true, shiftKey: true }), key("KeyK", { ctrlKey: true, shiftKey: true, getModifierState: () => true })]) {
    assert.deepEqual(recordGlobalShortcut(event), { error: "invalid" });
  }
});

test("physical right Alt fallback rejects synthesized AltGr without rejecting ordinary Ctrl+Alt", () => {
  const chord = key("KeyE", { ctrlKey: true, altKey: true });
  assert.deepEqual(recordGlobalShortcut(chord, true), { error: "invalid" });
  assert.deepEqual(recordGlobalShortcut(chord, false), { shortcut: "Control+Alt+KeyE" });
  assert.deepEqual(recordGlobalShortcut(key("KeyE", { altKey: true, metaKey: true }), true), { shortcut: "Alt+Super+KeyE" });
});

test("ignores modifier-only, repeats and IME/dead-key input", () => {
  for (const event of [key("ControlLeft", { ctrlKey: true }), key("KeyK", { repeat: true }), key("KeyK", { isComposing: true }), key("KeyK", { key: "Dead" }), key("KeyK", { key: "Process" })]) assert.equal(recordGlobalShortcut(event), null);
});

test("displays portable default and platform-specific physical key names", () => {
  assert.equal(displayGlobalShortcut("CmdOrCtrl+Shift+D", false), "Ctrl + Shift + D");
  assert.equal(displayGlobalShortcut("CmdOrCtrl+Shift+D", true), "Cmd + Shift + D");
  assert.equal(displayGlobalShortcut("Control+Alt+Shift+Digit2", false), "Ctrl + Alt + Shift + 2");
  assert.equal(displayGlobalShortcut("Super+Shift+KeyK", true), "Cmd + Shift + K");
});

test("maps native conflict, persistence and rollback errors to localizable messages", () => {
  for (const [error, suffix] of [["conflict:OS error", "Conflict"], ["save:disk full", "SaveError"], ["rollback:disk; OS", "RollbackError"], ["lastEntry", "LastEntry"], ["busy", "Busy"], ["invalid", "Invalid"], ["cleanup:OS", "CleanupError"], ["registration:OS", "Error"]]) assert.equal(globalShortcutErrorKey(error), `calendar.globalShortcut${suffix}`);
});

test("manual fallback submits explicitly to native validation and preserves window listener", async () => {
  const component = await readFile(new URL("../components/GlobalShortcutSettings.tsx", import.meta.url), "utf8");
  assert.match(component, /getCurrentWindow\(\)\.listen<string>/);
  assert.match(component, /<form onSubmit=\{\(event\) => \{\s*event\.preventDefault\(\);\s*void save\(config\.enabled, manualShortcut\.trim\(\)\);/);
  assert.match(component, /onChange=\{\(event\) => setManualShortcut\(event\.target\.value\)\}/);
  assert.match(component, /<label htmlFor="global-shortcut-manual-input">/);
  assert.match(component, /<button type="submit"/);
  for (const language of ["zh_CN", "en_US"]) {
    const { t } = translator(language);
    for (const suffix of ["Manual", "ManualLabel", "ManualHint", "Apply"]) {
      const label = `calendar.globalShortcut${suffix}`;
      assert.notEqual(t(label), label);
    }
  }
});
