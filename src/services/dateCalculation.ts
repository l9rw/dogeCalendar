import { Lunar, LunarYear, Solar } from "lunar-typescript";
import type { HolidayYears } from "./calendarData.ts";
import { CIVIL_MAX_YEAR, CIVIL_MIN_YEAR, differenceInDays, parseCivilDate } from "./dateTools.ts";

/** Excludes the entered start, includes the entered end, in either direction. */
export function calculateDateDifference(start: Date, end: Date, holidayYears: HolidayYears) {
  const first = parseCivilDate(start);
  const last = parseCivilDate(end);
  if (!first || !last) return null;
  const days = differenceInDays(first, last);
  const totalDays = Math.abs(days);
  let restdays = 0;
  const missingYears = new Set<number>();
  const ordinal = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
  // Normalize to an inclusive range, retaining the entered start exclusion
  // when walking backwards. UTC civil ordinals avoid DST-dependent durations.
  const low = days > 0 ? ordinal(first) + 1 : ordinal(last);
  const high = days > 0 ? ordinal(last) : ordinal(first) - 1;
  const lastYear = new Date(high * 86400000).getUTCFullYear();
  for (let year = new Date(low * 86400000).getUTCFullYear(); low <= high && year <= lastYear; year++) {
    const annual = holidayYears[year];
    if (!annual) { missingYears.add(year); continue; }
    const start = Math.max(low, Date.UTC(year, 0, 1) / 86400000);
    const end = Math.min(high, Date.UTC(year + 1, 0, 1) / 86400000 - 1);
    const count = end - start + 1;
    restdays += Math.floor(count / 7) * 2;
    const weekday = new Date(start * 86400000).getUTCDay();
    for (let i = 0; i < count % 7; i++) {
      if ((weekday + i) % 7 === 0 || (weekday + i) % 7 === 6) restdays++;
    }
    for (const [key, override] of Object.entries(annual)) {
      if (!key.startsWith(`${year}-`)) continue;
      const date = parseCivilDate(key);
      if (!date) continue;
      const day = ordinal(date);
      if (day < start || day > end) continue;
      const weekend = date.getDay() === 0 || date.getDay() === 6;
      if (override.status === "rest" && !weekend) restdays++;
      else if (override.status === "workday" && weekend) restdays--;
    }
  }
  return {
    days, totalDays, weeks: Math.floor(totalDays / 7), remainderDays: totalDays % 7,
    workdays: missingYears.size ? null : totalDays - restdays,
    restdays: missingYears.size ? null : restdays,
    missingYears: [...missingYears].sort((a, b) => a - b),
  };
}

// Early January 1900 belongs to lunar 1899. Allow that input year solely for
// reciprocal lookup; the resulting Gregorian date must still be in 1900..2100.
export function getLunarMonths(year: number): { month: number; days: number }[] {
  if (!Number.isInteger(year) || year < CIVIL_MIN_YEAR - 1 || year > CIVIL_MAX_YEAR) return [];
  return LunarYear.fromYear(year).getMonthsInYear().map((month) => ({ month: month.getMonth(), days: month.getDayCount() }));
}

export function solarToLunar(value: Date) {
  const date = parseCivilDate(value);
  if (!date) return null;
  const lunar = Solar.fromYmd(date.getFullYear(), date.getMonth() + 1, date.getDate()).getLunar();
  return { year: lunar.getYear(), month: lunar.getMonth(), day: lunar.getDay() };
}

/** Negative month numbers identify leap lunar months, never ordinary months. */
export function lunarToSolar(year: number, month: number, day: number): Date | null {
  if (!Number.isInteger(month) || !Number.isInteger(day)) return null;
  const lunarMonth = getLunarMonths(year).find((entry) => entry.month === month);
  if (!lunarMonth || day < 1 || day > lunarMonth.days) return null;
  try {
    const solar = Lunar.fromYmd(year, month, day).getSolar();
    const date = parseCivilDate(solar.toYmd());
    if (!date) return null;
    const roundTrip = solarToLunar(date);
    return roundTrip?.year === year && roundTrip.month === month && roundTrip.day === day ? date : null;
  } catch {
    return null;
  }
}
