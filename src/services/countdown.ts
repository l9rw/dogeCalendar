import { differenceInDays } from "./dateTools.ts";

// datetime-local values use the current system time zone, not UTC.
export function localDateTimeValue(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function initialCountdownTime(day?: string, now = new Date()): string {
  const soon = localDateTimeValue(new Date(now.getTime() + 5 * 60_000));
  if (!day) return soon;
  if (day !== localDateTimeValue(now).slice(0, 10)) return `${day}T09:00`;
  // Opening the editor from today must never silently select tomorrow.
  return soon.startsWith(`${day}T`) ? soon : `${day}T23:59`;
}

export function countdownTarget(value: string, now = Date.now(), recurring = false): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const date = new Date(value);
  // Reject impossible dates and local times skipped by daylight saving.
  if (!Number.isFinite(date.getTime()) || localDateTimeValue(date) !== value || (!recurring && date.getTime() <= now)) return null;
  return Math.floor(date.getTime() / 1000);
}

export function remainingTime(target: number, now: number): string {
  const seconds = Math.max(0, Math.ceil(target - now));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

export function nextCountdownText(event: { title: string; target_at: number }, today: Date, locale: string, t: (key: string) => string): string {
  const target = new Date(event.target_at * 1000);
  const days = differenceInDays(today, target);
  const when = days === 0 ? target.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }) : String(days);
  const label = days === 0 ? "countdown.nextToday" : days === 1 ? "countdown.nextTomorrow" : "countdown.nextDays";
  return t(label).replace(/\{(title|when)\}/g, (_, key) => key === "title" ? event.title : when);
}

export function validBarkServer(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" && !!url.hostname && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}
