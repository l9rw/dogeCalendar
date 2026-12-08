import assert from "node:assert/strict";
import test from "node:test";
import { calendarKeyAction, menuFocusIndex } from "./calendarKeyboard.ts";

const key = (key, overrides = {}) => ({ key, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, defaultPrevented: false, ...overrides });

test("open menus and dialogs block calendar navigation and jump shortcuts", () => {
  for (const value of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", " ", "j"]) {
    assert.equal(calendarKeyAction(key(value, { ctrlKey: value === "j" }), true, null), null);
  }
});

test("composition and already handled events cannot trigger date jump", () => {
  for (const overrides of [{ isComposing: true }, { defaultPrevented: true }, { altKey: true }]) {
    assert.equal(calendarKeyAction(key("j", { ctrlKey: true, ...overrides }), false, null), null);
  }
  assert.equal(calendarKeyAction(key("j", { ctrlKey: true }), false, null), "jump");
  assert.equal(calendarKeyAction(key("J", { metaKey: true }), false, null), "jump");
});

test("editing controls and menu descendants retain their own keyboard behavior", () => {
  const target = { isContentEditable: false, closest: (selector) => selector.includes("input") ? {} : null };
  assert.equal(calendarKeyAction(key("ArrowDown"), false, target), null);
  assert.equal(calendarKeyAction(key("j", { ctrlKey: true }), false, target), null);
  const button = { isContentEditable: false, closest: (selector) => selector.includes("button") ? {} : null };
  assert.equal(calendarKeyAction(key(" "), false, button), null);
  assert.equal(calendarKeyAction(key("ArrowRight"), false, button), "nextMonth");
});

test("roving menu focus wraps and supports Home and End without moving the calendar", () => {
  assert.equal(menuFocusIndex("ArrowDown", 6, 7), 0);
  assert.equal(menuFocusIndex("ArrowUp", 0, 7), 6);
  assert.equal(menuFocusIndex("Home", 4, 7), 0);
  assert.equal(menuFocusIndex("End", 2, 7), 6);
  assert.equal(menuFocusIndex("ArrowDown", -1, 7), 0);
  assert.equal(menuFocusIndex("ArrowUp", -1, 7), 6);
  assert.equal(menuFocusIndex("ArrowDown", 0, 0), null);
  assert.equal(menuFocusIndex("j", 0, 7), null);
});
