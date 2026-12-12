import type { HolidayYears } from "./calendarData.ts";
import { calculateDateDifference } from "./dateCalculation.ts";
import { parseCivilDate } from "./dateTools.ts";

export const YEAR_SUMMARY_PARAMETERS = [
  ["{days}", "days"],
  ["{workdays}", "workdays"],
  ["{restdays}", "restdays"],
  ["{nextEvent}", "nextEvent"],
  ["{date:yyyy-MM-dd}", "date"],
  ["{date:dddd}", "weekday"],
  ["{time:HH:mm:ss}", "time"],
] as const;

export function remainingYearDays(from: Date, holidayYears: HolidayYears) {
  const today = parseCivilDate(from);
  if (!today) return { days: NaN, workdays: null, restdays: null };
  const { days, workdays, restdays } = calculateDateDifference(today, new Date(today.getFullYear(), 11, 31, 12), holidayYears)!;
  return { days, workdays, restdays };
}

export function yearSummaryInterval(template: string): "second" | "minute" | "day" {
  let interval: "minute" | "day" = "day";
  for (const match of template.matchAll(/\{(?:date|time):([^{}]+)\}/g)) {
    const format = match[1].replace(/\[[^\]]*\]/g, "");
    if (format.includes("s")) return "second";
    if (/[HhmA]/.test(format)) interval = "minute";
  }
  return interval;
}

export function formatYearSummary(
  template: string,
  now: Date,
  counts: ReturnType<typeof remainingYearDays>,
  locale: string,
  unavailable: string,
  nextEvent = unavailable,
): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const formats: Record<string, string> = {
    yyyy: String(now.getFullYear()), yy: pad(now.getFullYear() % 100),
    M: String(now.getMonth() + 1), MM: pad(now.getMonth() + 1),
    MMM: now.toLocaleDateString(locale, { month: "short" }),
    MMMM: now.toLocaleDateString(locale, { month: "long" }),
    d: String(now.getDate()), dd: pad(now.getDate()),
    ddd: now.toLocaleDateString(locale, { weekday: "short" }),
    dddd: now.toLocaleDateString(locale, { weekday: "long" }),
    H: String(now.getHours()), HH: pad(now.getHours()),
    h: String(now.getHours() % 12 || 12), hh: pad(now.getHours() % 12 || 12),
    m: String(now.getMinutes()), mm: pad(now.getMinutes()),
    s: String(now.getSeconds()), ss: pad(now.getSeconds()),
    A: now.getHours() < 12 ? "AM" : "PM",
  };
  return template.replace(/\{nextEvent\}|\{(days|workdays|restdays)\}|\{(?:date|time):([^{}]+)\}/g, (match, count: keyof typeof counts | undefined, format: string | undefined) => {
    if (match === "{nextEvent}") return nextEvent;
    if (count) return counts[count] === null || !Number.isFinite(counts[count]) ? unavailable : String(counts[count]);
    // Bracketed segments in a date/time format are literal text.
    return format!.replace(/\[([^\]]*)\]|yyyy|yy|MMMM|MMM|MM|M|dddd|ddd|dd|d|HH|H|hh|h|mm|m|ss|s|A/g,
      (token, literal: string | undefined) => literal ?? formats[token] ?? token);
  });
}
