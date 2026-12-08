import assert from "node:assert/strict";
import { test } from "node:test";
import { clockAt, relativeOffsetMinutes, localizedClockDate, isClockDaytime } from "./worldClock.ts";

test("offset differences include fractional timezones and local DST", () => {
  assert.equal(relativeOffsetMinutes(480, -480), 0);
  assert.equal(relativeOffsetMinutes(330, -480), -150);
  assert.equal(relativeOffsetMinutes(-240, 240), 0);
  assert.equal(relativeOffsetMinutes(-300, 240), -60);
});

test("civil clock dates do not change with UTC parsing", () => {
  assert.match(localizedClockDate("2026-10-03", "en-US"), /Oct.*3|3.*Oct/);
  assert.equal(localizedClockDate("invalid", "en-US"), "invalid");
});

test("day illustration switches at 06:00 and 18:00 local clock time", () => {
  for (const time of ["00:00", "05:59", "18:00", "23:59"]) {
    assert.equal(isClockDaytime(time), false, time);
  }
  for (const time of ["06:00", "12:00", "17:59"]) {
    assert.equal(isClockDaytime(time), true, time);
  }
});

test("all faces use the same minute and handle cross-day fractional offsets", () => {
  const now = new Date("2026-12-08T18:30:00Z");
  const make = (timezone) => clockAt({ timezone, label: timezone, is_dst: false }, now, "en-US");
  assert.equal(make("Asia/Shanghai").time_24, "02:30");
  assert.equal(make("Asia/Shanghai").date, "2026-12-09");
  assert.equal(make("Asia/Kolkata").time_24, "00:00");
  assert.equal(make("Asia/Kolkata").offset_label, "UTC+05:30");
  assert.equal(make("Asia/Kathmandu").time_24, "00:15");
  assert.equal(make("Asia/Kathmandu").offset_minutes, 345);
});

test("clock faces update wall time and offset exactly across a DST transition", () => {
  const clock = { timezone: "America/New_York", label: "New York" };
  const before = clockAt(clock, new Date("2026-03-08T06:59:50Z"), "en-US");
  const after = clockAt(clock, new Date("2026-03-08T07:00:00Z"), "en-US");
  assert.equal(before.time_24, "01:59");
  assert.equal(before.offset_minutes, -300);
  assert.equal(after.time_24, "03:00");
  assert.equal(after.offset_minutes, -240);
  const invalid = { timezone: "Invalid/Zone", time_24: "12:00" };
  assert.equal(clockAt(invalid, new Date(), "en-US"), invalid);
});
