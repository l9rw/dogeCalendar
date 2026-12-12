import assert from "node:assert/strict";
import { test } from "node:test";
import { getCachedHolidayYears } from "./calendarData.ts";
import { parseCivilDate } from "./dateTools.ts";
import { formatYearSummary, remainingYearDays, yearSummaryInterval } from "./yearSummary.ts";

const date = (value) => parseCivilDate(value);

test("remaining year counts exclude today, include weekends and apply rest/workday overrides", () => {
  const years = { 2026: {
    "2026-12-26": { name: "Adjusted workday", status: "workday" },
    "2026-12-28": { name: "Holiday", status: "rest" },
    "2026-12-25": { name: "Today is excluded", status: "rest" },
  } };
  assert.deepEqual(remainingYearDays(date("2026-12-25"), years), { days: 6, workdays: 4, restdays: 2 });
  assert.deepEqual(remainingYearDays(date("2026-12-26"), { 2026: {} }), { days: 5, workdays: 4, restdays: 1 });
  assert.deepEqual(remainingYearDays(date("2026-12-30"), years), { days: 1, workdays: 1, restdays: 0 });
});

test("weekend make-up work and weekday holidays change totals independently", () => {
  assert.deepEqual(remainingYearDays(date("2026-12-25"), { 2026: {
    "2026-12-26": { name: "Work", status: "workday" },
  } }), { days: 6, workdays: 5, restdays: 1 });
  assert.deepEqual(remainingYearDays(date("2026-12-25"), { 2026: {
    "2026-12-28": { name: "Rest", status: "rest" },
  } }), { days: 6, workdays: 3, restdays: 3 });
});

test("missing annual data is not confused with zero remaining days", () => {
  assert.deepEqual(remainingYearDays(date("2026-12-30"), {}), { days: 1, workdays: null, restdays: null });
  assert.deepEqual(remainingYearDays(date("2026-12-31"), {}), { days: 0, workdays: 0, restdays: 0 });
  const invalid = remainingYearDays(new Date(NaN), {});
  assert.ok(Number.isNaN(invalid.days));
  assert.equal(invalid.workdays, null);
});

test("built-in Chinese holiday arrangements apply even on weekends", () => {
  const years = getCachedHolidayYears();
  assert.equal(years[2026]["2026-10-10"].status, "workday");
  const before = remainingYearDays(date("2026-10-09"), years);
  const after = remainingYearDays(date("2026-10-10"), years);
  assert.equal(before.workdays - after.workdays, 1);
  assert.equal(before.restdays, after.restdays);
});

test("leap years and DST transitions keep civil day totals stable", () => {
  const original = process.env.TZ;
  try {
    for (const zone of ["Asia/Shanghai", "America/New_York", "Europe/Berlin"]) {
      process.env.TZ = zone;
      assert.deepEqual(remainingYearDays(date("2024-01-01"), { 2024: {} }), { days: 365, workdays: 261, restdays: 104 });
      const result = remainingYearDays(date("2024-03-09"), { 2024: {} });
      assert.equal(result.days, result.workdays + result.restdays);
      assert.equal(result.days, 297);
    }
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});

const counts = { days: 49, workdays: 35, restdays: 14 };
const format = (template, locale = "en-US", data = counts) => formatYearSummary(template, new Date(2026, 10, 12, 13, 4, 5), data, locale, "Unavailable");

test("templates preserve fixed text, empty text, unknown parameters and repeated placeholders", () => {
  assert.equal(format("Remember to rest"), "Remember to rest");
  assert.equal(format(""), "");
  assert.equal(format("{days}/{days} {workdays} {restdays}"), "49/49 35 14");
  assert.equal(format("{unknown} <b>text</b> {date}"), "{unknown} <b>text</b> {date}");
  assert.equal(format("{workdays}/{restdays}/{days}", "en-US", { days: 49, workdays: null, restdays: null }), "Unavailable/Unavailable/49");
  assert.equal(format("{workdays}/{restdays}/{days}", "en-US", { days: 0, workdays: 0, restdays: 0 }), "0/0/0");
});

test("date/time parameters support padded values, localized weekdays and literal text", () => {
  assert.equal(format("{date:yyyy-MM-dd} {time:HH:mm:ss}"), "2026-11-12 13:04:05");
  assert.equal(format("{date:yy/M/d} {time:H:m:s h hh A}"), "26/11/12 13:4:5 1 01 PM");
  assert.equal(format("{date:yyyy年MM月dd日 dddd}", "zh-CN"), "2026年11月12日 星期四");
  assert.equal(format("{date:ddd MMM MMMM}"), "Thu Nov November");
  assert.equal(format("{time:[Time] HH:mm}"), "Time 13:04");
  assert.equal(format("{date:[Today] yyyy-MM-dd}"), "Today 2026-11-12");
  assert.equal(formatYearSummary("{time:h hh A}", new Date(2026, 0, 1, 0), counts, "en-US", "Unavailable"), "12 12 AM");
});

test("nextEvent works in the preview and footer without expanding tokens in a title", () => {
  const value = "Trip {days} $&";
  assert.equal(formatYearSummary("{nextEvent} / {days} / {nextEvent}", date("2026-12-01"), counts, "en-US", "Unavailable", value), `${value} / 49 / ${value}`);
  assert.equal(formatYearSummary("{nextEvent}", date("2026-12-01"), counts, "en-US", "Unavailable", "No upcoming countdowns"), "No upcoming countdowns");
  assert.equal(yearSummaryInterval("{nextEvent}"), "day");
});

test("templates follow their fastest time token, ignoring literals and unknown fields", () => {
  for (const value of ["Fixed text", "{days}", "{date:yyyy-MM-dd}", "HH:mm:ss", "{date:[Today is] yyyy-MM-dd}", "{other:s}"]) assert.equal(yearSummaryInterval(value), "day");
  for (const value of ["{time:HH:mm}", "{date:yyyy-MM-dd HH:mm}", "{time:A}", "{time:[seconds] mm}"]) assert.equal(yearSummaryInterval(value), "minute");
  for (const value of ["{time:HH:mm:ss}", "{time:h:mm} {date:s}", "{time:ss} {time:m}"]) assert.equal(yearSummaryInterval(value), "second");
});
