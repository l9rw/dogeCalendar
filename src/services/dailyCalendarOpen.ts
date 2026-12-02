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
