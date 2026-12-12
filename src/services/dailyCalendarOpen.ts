// Matches the serialized Rust OpenTarget. Only a normal open follows the home preference.
export type OpenTarget = "home" | "settings" | "update" | "about";

export function openDestination(target: OpenTarget, marketPinned: boolean) {
  return target === "home" ? (marketPinned ? "markets" : "calendar") : target;
}

export function createDailyCalendarOpenHandler(options: {
  isEnabled: () => boolean;
  returnToToday: (date: Date) => void;
}) {
  let lastOpenedDay: string | undefined;
  return (date = new Date()) => {
    const day = date.toDateString();
    if (lastOpenedDay === day) return;
    // Count the open even when disabled, so changing the setting does not
    // interrupt browsing on a later open that same day.
    lastOpenedDay = day;
    if (options.isEnabled()) options.returnToToday(date);
  };
}
