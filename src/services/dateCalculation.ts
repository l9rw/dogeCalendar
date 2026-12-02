import { Lunar, LunarYear, Solar } from "lunar-typescript";
import type { HolidayYears } from "./calendarData.ts";
import { addCalendarDays, CIVIL_MAX_YEAR, CIVIL_MIN_YEAR, differenceInDays, formatCivilDate, parseCivilDate } from "./dateTools.ts";

/** Excludes the entered start, includes the entered end, in either direction. */
export function calculateDateDifference(start: Date, end: Date, holidayYears: HolidayYears) {
  const first = parseCivilDate(start);
  const last = parseCivilDate(end);
  if (!first || !last) return null;
  const days = differenceInDays(first, last);
  const totalDays = Math.abs(days);
  const direction = Math.sign(days);
  let restdays = 0;
  const missingYears = new Set<number>();
  for (let offset = 1; offset <= totalDays; offset++) {
    const date = addCalendarDays(first, direction * offset)!;
    const annual = holidayYears[date.getFullYear()];
    if (!annual) { missingYears.add(date.getFullYear()); continue; }
    const status = annual[formatCivilDate(date)]?.status;
    if (status === "rest" || (status !== "workday" && (date.getDay() === 0 || date.getDay() === 6))) restdays++;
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
