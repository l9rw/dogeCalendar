import type { WorldClockSnapshot } from "./ipc";

export function relativeOffsetMinutes(offsetMinutes: number, localTimezoneOffset: number): number {
  return offsetMinutes + localTimezoneOffset;
}

// A clock-based illustration, not an astronomical sunrise/sunset calculation.
export function isClockDaytime(time24: string): boolean {
  const hour = Number(time24.split(":")[0]);
  return hour >= 6 && hour < 18;
}

export function localizedClockDate(value: string, locale: string): string {
  const date = new Date(`${value}T12:00:00`);
  return Number.isFinite(date.getTime()) ? date.toLocaleDateString(locale, { month: "short", day: "numeric", weekday: "short" }) : value;
}
// All faces share one instant; native snapshots still supply DST metadata.
export function clockAt(clock: WorldClockSnapshot, now: Date, locale: string): WorldClockSnapshot {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: clock.timezone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(now);
    const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    const wall = Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day), Number(values.hour), Number(values.minute));
    const offset = Math.round((wall - Math.floor(now.getTime() / 60000) * 60000) / 60000);
    const date = `${values.year}-${values.month}-${values.day}`;
    return {
      ...clock, time_24: `${values.hour}:${values.minute}`,
      time_12: now.toLocaleTimeString(locale, { timeZone: clock.timezone, hour: "2-digit", minute: "2-digit", hour12: true }),
      date, offset_minutes: offset,
      offset_label: `UTC${offset < 0 ? "-" : "+"}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0")}:${String(Math.abs(offset) % 60).padStart(2, "0")}`,
      is_today: date === `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`,
    };
  } catch { return clock; }
}
