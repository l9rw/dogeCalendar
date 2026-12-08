import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { holidayOverrides } from "../data/holidayOverrides.ts";
import { getCachedHolidayYears } from "./calendarData.ts";
import { calculateDateDifference, getLunarMonths, lunarToSolar, solarToLunar } from "./dateCalculation.ts";
import { addCalendarDays, differenceInDays, formatCivilDate, parseCivilDate } from "./dateTools.ts";

const date = (value) => {
  const result = parseCivilDate(value);
  assert.ok(result, value);
  return result;
};
const difference = (start, end, years = holidayOverrides) => calculateDateDifference(date(start), date(end), years);

test("date difference uses real holiday overrides, including working Saturdays and weekday holidays", () => {
  assert.equal(new Date(2026, 9, 10).getDay(), 6);
  const adjustedSaturday = difference("2026-10-09", "2026-10-10");
  assert.equal(adjustedSaturday.workdays, 1);
  assert.equal(adjustedSaturday.restdays, 0);
  const holiday = difference("2026-09-30", "2026-10-07");
  assert.equal(holiday.days, 7);
  assert.equal(holiday.workdays, 0);
  assert.equal(holiday.restdays, 7);
  const fullRange = difference("2026-09-30", "2026-10-11");
  assert.equal(fullRange.workdays, 3);
  assert.equal(fullRange.restdays, 8);
});

test("forward and reverse both exclude the entered start and include the entered end", () => {
  const years = { 2026: {
    "2026-10-09": { name: "Test rest", status: "rest" },
    "2026-10-10": { name: "Test work", status: "workday" },
  } };
  assert.deepEqual(difference("2026-10-09", "2026-10-10", years), {
    days: 1, totalDays: 1, weeks: 0, remainderDays: 1, workdays: 1, restdays: 0, missingYears: [],
  });
  assert.deepEqual(difference("2026-10-10", "2026-10-09", years), {
    days: -1, totalDays: 1, weeks: 0, remainderDays: 1, workdays: 0, restdays: 1, missingYears: [],
  });
});

test("same date has zero days and known zero counts even without annual data", () => {
  assert.deepEqual(difference("2099-01-01", "2099-01-01", {}), {
    days: 0, totalDays: 0, weeks: 0, remainderDays: 0, workdays: 0, restdays: 0, missingYears: [],
  });
});

test("whole weeks and remainder describe absolute span, not working weeks", () => {
  for (const [a, b, days] of [["2026-10-01", "2026-10-18", 17], ["2026-10-18", "2026-10-01", -17]]) {
    const result = difference(a, b);
    assert.equal(result.days, days);
    assert.equal(result.weeks, 2);
    assert.equal(result.remainderDays, 3);
    assert.equal(result.workdays + result.restdays, 17);
  }
});

test("cross-year counts use each included date's annual schedule", () => {
  const years = {
    2026: { "2026-12-31": { name: "Rest", status: "rest" } },
    2027: { "2027-01-01": { name: "Work", status: "workday" } },
  };
  const result = difference("2026-12-30", "2027-01-03", years);
  assert.equal(result.days, 4);
  assert.equal(result.workdays, 1);
  assert.equal(result.restdays, 3);
  assert.deepEqual(result.missingYears, []);
  assert.deepEqual(difference("2026-12-31", "2027-01-01", { 2027: {} }).missingYears, []);
  assert.deepEqual(difference("2027-01-01", "2026-12-31", { 2027: {} }).missingYears, [2026]);
});

test("unknown years make both schedule counts unavailable without weekend estimates or partial totals", () => {
  const result = difference("2026-12-30", "2028-01-02", { 2026: {} });
  assert.equal(result.days, 368);
  assert.equal(result.workdays, null);
  assert.equal(result.restdays, null);
  assert.deepEqual(result.missingYears, [2027, 2028]);
  const reverse = difference("2028-01-02", "2026-12-30", { 2026: {} });
  assert.equal(reverse.days, -368);
  assert.deepEqual(reverse.missingYears, [2027, 2028]);
});

test("calculator consumes existing validated holiday cache and preserves built-in precedence", () => {
  const previous = globalThis.localStorage;
  const data = JSON.stringify({ schema: 1, years: {
    2099: { year: 2099, source: "test", version: "1", fetchedAt: Date.now(), data: {
      "2099-01-05": { name: "Cached rest", status: "rest" },
    } },
    2026: { year: 2026, source: "test", version: "1", fetchedAt: Date.now(), data: {
      "2026-10-10": { name: "Must not replace built-in", status: "rest" },
    } },
  } });
  globalThis.localStorage = { getItem: () => data };
  try {
    const years = getCachedHolidayYears();
    assert.equal(difference("2099-01-04", "2099-01-05", years).restdays, 1);
    assert.equal(difference("2026-10-09", "2026-10-10", years).workdays, 1);
    assert.equal(difference("2098-01-01", "2098-01-02", years).workdays, null);
  } finally {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  }
});

test("difference rejects invalid dates and handles the complete supported Gregorian range", () => {
  assert.equal(calculateDateDifference(new Date(NaN), date("2026-01-01"), {}), null);
  assert.equal(calculateDateDifference(new Date(1899, 11, 31, 12), date("2026-01-01"), {}), null);
  assert.equal(calculateDateDifference(date("2026-01-01"), new Date(2101, 0, 1, 12), {}), null);
  const full = difference("1900-01-01", "2100-12-31", {});
  assert.equal(full.totalDays, 73413);
  assert.equal(full.weeks * 7 + full.remainderDays, full.totalDays);
  assert.equal(full.workdays, null);
});

test("solar/lunar reciprocal lookup distinguishes ordinary and leap months", () => {
  assert.deepEqual(solarToLunar(date("2023-03-22")), { year: 2023, month: -2, day: 1 });
  assert.equal(formatCivilDate(lunarToSolar(2023, -2, 1)), "2023-03-22");
  assert.equal(formatCivilDate(lunarToSolar(2023, 2, 1)), "2023-02-20");
  assert.equal(formatCivilDate(lunarToSolar(2024, 1, 1)), "2024-02-10");
  assert.deepEqual(getLunarMonths(2023).map((entry) => entry.month), [1, 2, -2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
});

test("lunar validation rejects missing leap months, invalid month days, fractions and rollover", () => {
  for (const args of [[2024, -2, 1], [2023, -3, 1], [2023, 0, 1], [2023, 13, 1], [2023, 1, 0], [2023, 1, 31], [2023.5, 1, 1], [2023, 1.5, 1], [2023, 1, 1.5], [NaN, 1, 1], [2101, 1, 1]]) {
    assert.equal(lunarToSolar(...args), null, String(args));
  }
  for (const year of [1900, 2023, 2025, 2026, 2100]) {
    for (const month of getLunarMonths(year)) {
      assert.equal(lunarToSolar(year, month.month, month.days + 1), null);
      const solar = lunarToSolar(year, month.month, month.days);
      if (solar) assert.deepEqual(solarToLunar(solar), { year, month: month.month, day: month.days });
    }
  }
});

test("reciprocal boundary lookup allows lunar 1899 only when Gregorian date is supported", () => {
  for (const value of ["1900-01-01", "1900-01-30", "1900-01-31", "2100-12-31"]) {
    const lunar = solarToLunar(date(value));
    assert.equal(formatCivilDate(lunarToSolar(lunar.year, lunar.month, lunar.day)), value);
  }
  assert.equal(solarToLunar(date("1900-01-01")).year, 1899);
  assert.equal(lunarToSolar(1899, 1, 1), null);
  assert.equal(lunarToSolar(2100, 12, 30), null);
  assert.equal(solarToLunar(new Date(1899, 11, 31, 12)), null);
  assert.deepEqual(getLunarMonths(1898), []);
  assert.deepEqual(getLunarMonths(2101), []);
});

test("sampled Gregorian dates round trip across every supported year", () => {
  for (let year = 1900; year <= 2100; year++) {
    const solar = date(`${year}-06-15`);
    const lunar = solarToLunar(solar);
    assert.equal(formatCivilDate(lunarToSolar(lunar.year, lunar.month, lunar.day)), formatCivilDate(solar));
  }
});

test("local civil arithmetic and lunar conversion stay safe across timezones and DST", () => {
  const calculationUrl = new URL("./dateCalculation.ts", import.meta.url).href;
  const dateUrl = new URL("./dateTools.ts", import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { calculateDateDifference, lunarToSolar, solarToLunar } from ${JSON.stringify(calculationUrl)};
    import { parseCivilDate, formatCivilDate } from ${JSON.stringify(dateUrl)};
    for (const [a,b] of [['2026-03-07','2026-03-09'],['2026-10-31','2026-11-02']]) {
      const start = parseCivilDate(a), end = parseCivilDate(b);
      assert.equal(calculateDateDifference(start,end,{2026:{}}).days,2);
      assert.equal(calculateDateDifference(end,start,{2026:{}}).days,-2);
      for (const [a,b] of [[start,end],[end,start]]) {
        const count=calculateDateDifference(a,b,{2026:{}});
        assert.equal(count.workdays,a===start?1:0);
        assert.equal(count.restdays,a===start?1:2);
      }
      const lunar = solarToLunar(start), result = lunarToSolar(lunar.year,lunar.month,lunar.day);
      assert.equal(formatCivilDate(result),a);
      assert.equal(result.getHours(),12);
    }
  `;
  for (const TZ of ["America/New_York", "Asia/Shanghai", "Pacific/Auckland"]) {
    const run = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
      env: { ...process.env, TZ }, encoding: "utf8",
    });
    assert.equal(run.status, 0, `${TZ}: ${run.stderr}`);
  }
});

function enumeratedDifference(first, last, years) {
  const days = differenceInDays(first, last);
  let restdays = 0;
  const missing = new Set();
  for (let offset = 1; offset <= Math.abs(days); offset++) {
    const date = addCalendarDays(first, Math.sign(days) * offset);
    const annual = years[date.getFullYear()];
    if (!annual) { missing.add(date.getFullYear()); continue; }
    const status = annual[formatCivilDate(date)]?.status;
    if (status === "rest" || (status !== "workday" && [0, 6].includes(date.getDay()))) restdays++;
  }
  return { days, totalDays: Math.abs(days), weeks: Math.floor(Math.abs(days) / 7), remainderDays: Math.abs(days) % 7,
    workdays: missing.size ? null : Math.abs(days) - restdays, restdays: missing.size ? null : restdays,
    missingYears: [...missing].sort((a, b) => a - b) };
}

test("whole-week algorithm matches day enumeration for all weekdays, remainders and directions", () => {
  const years = { ...holidayOverrides, 1900: {}, 2099: {}, 2100: {} };
  const bases = ["1900-01-01", "2014-05-28", "2018-12-24", "2024-02-25", "2026-03-03", "2099-12-24"];
  for (const base of bases) {
    for (let weekday = 0; weekday < 7; weekday++) {
      const first = addCalendarDays(date(base), weekday);
      for (const length of [0, 1, 2, 3, 4, 5, 6, 7, 8, 13, 14, 28, 365, 400]) {
        const last = addCalendarDays(first, length);
        if (!last) continue;
        for (const [a, b] of [[first, last], [last, first]]) {
          assert.deepEqual(calculateDateDifference(a, b, years), enumeratedDifference(a, b, years), `${base} ${weekday} ${length}`);
        }
      }
    }
  }
});

test("full 201-year calculation counts weekends without day-by-day Date allocation", (context) => {
  const NativeDate = Date;
  let allocations = 0;
  class CountedDate extends NativeDate {
    constructor(...args) { super(...args); allocations++; }
  }
  context.mock.property(globalThis, "Date", CountedDate);
  const years = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [1900 + i, {}]));
  const result = calculateDateDifference(new Date(1900, 0, 1, 12), new Date(2100, 11, 31, 12), years);
  assert.equal(result.totalDays, 73413);
  const first = Date.UTC(1900, 0, 2), end = Date.UTC(2100, 11, 31);
  let weekends = 0;
  for (let t = first; t <= end; t += 86400000) if ([0, 6].includes(new NativeDate(t).getUTCDay())) weekends++;
  assert.equal(result.restdays, weekends);
  assert.equal(result.workdays, result.totalDays - weekends);
  assert.ok(allocations < 500, `allocated ${allocations} Dates`);
});

test("corrected historic cross-year makeup days affect working-day totals", () => {
  assert.equal(difference("2018-12-28", "2018-12-29").workdays, 1);
  assert.equal(difference("2018-12-29", "2019-01-01").restdays, 3);
  assert.equal(difference("2011-12-30", "2011-12-31").workdays, 1);
  assert.equal(difference("2007-12-28", "2008-01-01").workdays, 1);
});

test("overrides remain live between calls rather than being hidden in a stale prefix cache", () => {
  const years = { 2026: { "2026-03-09": { name: "test", status: "rest" } } };
  assert.equal(difference("2026-03-08", "2026-03-09", years).restdays, 1);
  years[2026]["2026-03-09"].status = "workday";
  assert.equal(difference("2026-03-08", "2026-03-09", years).restdays, 0);
});
