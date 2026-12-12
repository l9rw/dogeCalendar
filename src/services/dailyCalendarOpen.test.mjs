import assert from "node:assert/strict";
import test from "node:test";
import { menuBarLabels } from "../data/i18n.ts";
import { createDailyCalendarOpenHandler, openDestination } from "./dailyCalendarOpen.ts";

function fixture(enabled = true) {
  const dates = [];
  const open = createDailyCalendarOpenHandler({
    isEnabled: () => enabled,
    returnToToday: (date) => dates.push(date),
  });
  return { open, dates, setEnabled: (value) => { enabled = value; } };
}

test("first open returns to today and later opens preserve browsing position", () => {
  const f = fixture();
  const first = new Date(2026, 10, 12, 8);
  f.open(first);
  f.open(new Date(2026, 10, 12, 12));
  f.open(new Date(2026, 10, 12, 18));
  assert.deepEqual(f.dates, [first]);
});

test("the next open after a day, month or year change returns to today once", () => {
  const f = fixture();
  for (const date of [new Date(2026, 10, 30, 23), new Date(2026, 11, 1, 9), new Date(2027, 0, 1, 10)]) {
    f.open(date);
    f.open(date);
  }
  assert.equal(f.dates.length, 3);
  assert.equal(f.dates.at(-1).getFullYear(), 2027);
});

test("disabled setting preserves position across days and enabling waits for next day", () => {
  const f = fixture(false);
  f.open(new Date(2026, 10, 12, 8));
  f.open(new Date(2026, 10, 13, 8));
  assert.deepEqual(f.dates, []);
  f.setEnabled(true);
  f.open(new Date(2026, 10, 13, 12));
  assert.deepEqual(f.dates, []);
  f.open(new Date(2026, 10, 14, 8));
  assert.equal(f.dates.length, 1);
});

test("date changes alone do not interrupt browsing before another open", () => {
  const f = fixture();
  f.open(new Date(2026, 10, 12, 23, 59));
  assert.equal(f.dates.length, 1);
  f.open(new Date(2026, 10, 15, 9));
  assert.equal(f.dates.length, 2);
  assert.equal(f.dates[1].getDate(), 15);
});

test("daily boundary uses the local calendar date rather than UTC", () => {
  const original = process.env.TZ;
  process.env.TZ = "Asia/Shanghai";
  try {
    const f = fixture();
    f.open(new Date("2026-11-12T15:59:00Z"));
    f.open(new Date("2026-11-12T16:01:00Z"));
    f.open(new Date("2026-11-13T01:00:00Z"));
    assert.deepEqual(f.dates.map((date) => date.getDate()), [12, 13]);
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});

test("home respects pinning and explicit menu destinations always win", () => {
  assert.equal(openDestination("home", false), "calendar");
  assert.equal(openDestination("home", true), "markets");
  for (const target of ["settings", "about", "update"]) {
    assert.equal(openDestination(target, true), target);
    assert.equal(openDestination(target, false), target);
  }
});

test("native menu and Sunday-first icon labels follow the UI locale", () => {
  const zh = menuBarLabels("zh_CN");
  const en = menuBarLabels("en_US");
  assert.deepEqual(zh.weekdays, ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]);
  assert.deepEqual(en.weekdays, ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);
  for (const key of ["openCalendar", "settings", "onlineUpdate", "about", "quit", "tooltip"]) {
    assert.match(zh[key], /[\p{Script=Han}]/u);
    assert.match(en[key], /^[A-Za-z ]+$/);
  }
});
