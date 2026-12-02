import { useEffect, useMemo, useRef, useState } from "react";
import type { HolidayYears } from "../services/calendarData";
import { addCalendarDays, formatCivilDate, parseCivilDate } from "../services/dateTools";
import { calculateDateDifference, getLunarMonths, lunarToSolar, solarToLunar } from "../services/dateCalculation";

type Props = {
  selected: Date;
  holidayYears: HolidayYears;
  t: (key: string) => string;
  onClose: () => void;
  onJump: (date: Date) => void;
};

export function DateJumpDialog({ selected, holidayYears, t, onClose, onJump }: Props) {
  const [initialDate] = useState(() => parseCivilDate(selected) ?? parseCivilDate(new Date())!);
  const [mode, setMode] = useState<"direct" | "calculate" | "difference">("direct");
  const [calendar, setCalendar] = useState<"solar" | "lunar">("solar");
  const [input, setInput] = useState(() => formatCivilDate(initialDate));
  const [endInput, setEndInput] = useState(() => formatCivilDate(initialDate));
  const [direction, setDirection] = useState<1 | -1>(1);
  const [dayInput, setDayInput] = useState("1");
  const initialLunar = solarToLunar(initialDate)!;
  const [lunarYear, setLunarYear] = useState(String(initialLunar.year));
  const [lunarMonth, setLunarMonth] = useState(initialLunar.month);
  const [lunarDay, setLunarDay] = useState(String(initialLunar.day));
  const formRef = useRef<HTMLFormElement>(null);
  const months = useMemo(() => getLunarMonths(Number(lunarYear)), [lunarYear]);
  const base = parseCivilDate(input);
  const end = parseCivilDate(endInput);
  const offset = /^\d+$/.test(dayInput) ? Number(dayInput) : NaN;
  const validOffset = Number.isSafeInteger(offset);
  const direct = calendar === "solar" ? base : lunarToSolar(Number(lunarYear), lunarMonth, Number(lunarDay));
  const result = mode === "direct" ? direct : mode === "difference" ? end
    : base && validOffset ? addCalendarDays(base, direction * offset) : null;
  const difference = useMemo(() => mode === "difference" && base && end
    ? calculateDateDifference(base, end, holidayYears) : null, [mode, input, endInput, holidayYears]);
  const lunarResult = result ? solarToLunar(result) : null;
  const validation = mode === "direct" ? (!direct ? t(calendar === "lunar" ? "calendar.invalidLunarDate" : "calendar.invalidDate") : "")
    : !base || (mode === "difference" && !end) ? t("calendar.invalidDate")
    : mode === "calculate" && !validOffset ? t("calendar.invalidDays")
    : !result ? t("calendar.calculationOutOfRange") : "";
  const interpolate = (key: string, values: Record<string, string | number>) =>
    t(key).replace(/\{(\w+)\}/g, (token, name: string) => String(values[name] ?? token));
  const monthLabel = (month: number) => `${month < 0 ? t("calendar.leapMonth") + " " : ""}${Math.abs(month)}`;

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const background: { element: HTMLElement; inert: boolean }[] = [];
    let branch: HTMLElement | null = formRef.current;
    // Inert sibling branches, not ancestors: the dialog must remain interactive.
    while (branch && !branch.classList.contains("calendar-shell")) {
      for (const sibling of branch.parentElement?.children ?? []) {
        if (sibling instanceof HTMLElement && sibling !== branch) {
          background.push({ element: sibling, inert: sibling.inert });
          sibling.inert = true;
        }
      }
      branch = branch.parentElement;
    }
    formRef.current?.querySelector<HTMLInputElement>("input")?.focus();
    return () => {
      for (const { element, inert } of background) element.inert = inert;
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  const switchCalendar = (next: "solar" | "lunar") => {
    if (next === "lunar" && base) {
      const lunar = solarToLunar(base)!;
      setLunarYear(String(lunar.year)); setLunarMonth(lunar.month); setLunarDay(String(lunar.day));
    } else if (next === "solar" && direct) setInput(formatCivilDate(direct));
    setCalendar(next);
  };

  return <form ref={formRef} className="popover date-jump" role="dialog" aria-modal="true" aria-label={t("calendar.jump")} noValidate
    onSubmit={(event) => { event.preventDefault(); if (!validation && result) onJump(result); }}
    onKeyDown={(event) => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); onClose(); }
      if (event.key === "Tab") {
        const controls = formRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled)");
        const first = controls?.[0];
        const last = controls?.[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    }}>
    <button type="button" className="popover-close" aria-label={t("settings.close")} onClick={onClose}>×</button>
    <strong className="date-jump-title">{t("calendar.jump")}</strong>
    <div className="date-jump-modes" role="group" aria-label={t("calendar.jumpMode")}>
      {(["direct", "calculate", "difference"] as const).map((value) => <button type="button" key={value} className="info-button" aria-pressed={mode === value}
        onClick={() => setMode(value)}>{t(value === "direct" ? "calendar.directJump" : value === "calculate" ? "calendar.calculateDate" : "calendar.dateDifference")}</button>)}
    </div>
    {mode === "direct" && <div className="date-jump-field">
      <label htmlFor="jump-calendar">{t("calendar.calendarType")}</label>
      <select id="jump-calendar" className="settings-select" value={calendar} onChange={(event) => switchCalendar(event.target.value as "solar" | "lunar")}>
        <option value="solar">{t("calendar.solarDate")}</option><option value="lunar">{t("calendar.lunarDate")}</option>
      </select>
    </div>}
    {mode === "direct" && calendar === "lunar" ? <div className="date-jump-lunar">
      <div className="date-jump-field"><label htmlFor="jump-lunar-year">{t("calendar.lunarYear")}</label>
        <input id="jump-lunar-year" className="settings-select" type="number" min="1899" max="2100" step="1" value={lunarYear} onChange={(event) => setLunarYear(event.target.value)} required /></div>
      <div className="date-jump-field"><label htmlFor="jump-lunar-month">{t("calendar.lunarMonth")}</label>
        <select id="jump-lunar-month" className="settings-select" value={months.some((entry) => entry.month === lunarMonth) ? lunarMonth : ""} onChange={(event) => setLunarMonth(Number(event.target.value))} required>
          <option value="" disabled>{t("calendar.chooseMonth")}</option>
          {months.map((entry) => <option key={entry.month} value={entry.month}>{monthLabel(entry.month)}</option>)}
        </select></div>
      <div className="date-jump-field"><label htmlFor="jump-lunar-day">{t("calendar.lunarDay")}</label>
        <input id="jump-lunar-day" className="settings-select" type="number" min="1" max={months.find((entry) => entry.month === lunarMonth)?.days ?? 30} step="1" value={lunarDay} onChange={(event) => setLunarDay(event.target.value)} required /></div>
    </div> : <div className="date-jump-field">
      <label htmlFor="jump-date">{t(mode === "difference" ? "calendar.startDate" : mode === "calculate" ? "calendar.baseDate" : "calendar.targetDate")}</label>
      <input id="jump-date" type="date" min="1900-01-01" max="2100-12-31" className="settings-select" value={input} onChange={(event) => setInput(event.target.value)} required />
    </div>}
    {mode === "calculate" && <>
      <div className="date-jump-offset">
        <div className="date-jump-field"><label htmlFor="jump-direction">{t("calendar.direction")}</label>
          <select id="jump-direction" className="settings-select" value={direction} onChange={(event) => setDirection(Number(event.target.value) as 1 | -1)}>
            <option value={1}>{t("calendar.daysAfter")}</option><option value={-1}>{t("calendar.daysBefore")}</option>
          </select></div>
        <div className="date-jump-field"><label htmlFor="jump-days">{t("calendar.dayCount")}</label>
          <input id="jump-days" className="settings-select" type="number" min="0" step="1" inputMode="numeric" value={dayInput} onChange={(event) => setDayInput(event.target.value)} aria-describedby="jump-calculation-hint" required /></div>
      </div>
      <p id="jump-calculation-hint" className="date-jump-hint">{t("calendar.calculationHint")}</p>
    </>}
    {mode === "difference" && <>
      <div className="date-jump-field"><label htmlFor="jump-end-date">{t("calendar.endDate")}</label>
        <input id="jump-end-date" type="date" min="1900-01-01" max="2100-12-31" className="settings-select" value={endInput} onChange={(event) => setEndInput(event.target.value)} required /></div>
      <p className="date-jump-hint">{t("calendar.differenceHint")}</p>
      {difference && <output className="date-jump-result" aria-live="polite">
        <strong>{interpolate("calendar.differenceDays", { days: difference.totalDays })}</strong>
        <span>{interpolate("calendar.differenceWeeks", { weeks: difference.weeks, days: difference.remainderDays })}</span>
        <span>{interpolate("calendar.differenceSchedule", { workdays: difference.workdays ?? t("calendar.scheduleUnavailable"), restdays: difference.restdays ?? t("calendar.scheduleUnavailable") })}</span>
        <span>{t("calendar.scheduleBasis")}</span>
        {!!difference.missingYears.length && <span>{interpolate("calendar.differenceUnknown", { years: difference.missingYears.join(", ") })}</span>}
      </output>}
    </>}
    {mode === "direct" && <p className="date-jump-hint">{t("calendar.lunarRangeHint")}</p>}
    {mode !== "difference" && result && lunarResult && <output className="date-jump-result" aria-live="polite">
      <span>{t("calendar.calculationResult")}</span>
      <strong>{t("calendar.solarDate")}: {formatCivilDate(result)} · {t(`weekday.full.${["sun", "mon", "tue", "wed", "thu", "fri", "sat"][result.getDay()]}`)}</strong>
      <span>{t("calendar.lunarDate")}: {lunarResult.year} / {monthLabel(lunarResult.month)} / {lunarResult.day}</span>
    </output>}
    {validation && <span className="date-format-error" role="alert">{validation}</span>}
    <button className="info-button" type="submit" disabled={!!validation}>{t(mode === "difference" ? "calendar.goToEnd" : "calendar.go")}</button>
  </form>;
}
