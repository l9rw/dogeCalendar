import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { startVisibleClock } from "./services/visibleClock";
import { createDailyCalendarOpenHandler } from "./services/dailyCalendarOpen";
import { openUrl } from "@tauri-apps/plugin-opener";
import { fetchHolidayYear, getCalendarMeta, dateKey, getCachedHolidayYears, cancelHolidayRequests, getHolidayCountdown, type HolidayYear } from "./services/calendarData";
import type { Huangli } from "./services/huangli";
import { isDetailModuleAvailable } from "./services/modulePreferences";
import {
  useSettingsStore,
  effectiveAppearance,
  applyAppearance,
  resolveLanguage,
  type Theme,
} from "./stores/settingsStore";
import { translator } from "./data/i18n";
import { HeaderWeather, WeatherCard } from "./components/WeatherCard";
import { WorldClockStrip } from "./components/WorldClockStrip";
import { SettingsPanel } from "./components/SettingsPanel";
import { AppearancePanel } from "./components/AppearancePanel";
import { StorageNotice } from "./components/StorageNotice";
import { YearSummaryText } from "./components/YearSummary";
import { useCountdownCalendar } from "./hooks/useCountdownCalendar";
import { useUpdates } from "./hooks/useUpdates";
import { useVisibleDate } from "./hooks/useVisibleDate";
import { calendarKeyAction, menuFocusIndex } from "./services/calendarKeyboard";
import { nextCountdownText } from "./services/countdown";
import { parseCivilDate } from "./services/dateTools";
import { DateJumpDialog } from "./components/DateJumpDialog";
import { MarketPanel } from "./components/MarketPanel";

type CalendarDay = {
  date: Date;
  lunarLabel: string;
  label?: string;
  holiday?: string;
  holidayType: "holiday" | "rest" | "workday" | "none";
  isCurrentMonth: boolean;
  isToday: boolean;
  isWeekend: boolean;
  isRest: boolean;
  isWorkday: boolean;
  weekNumber?: number;
};

type CalendarView = "month" | "year";
const REPOSITORY_URL = "https://github.com/l9rw/dogeCalendar";
const FEEDBACK_URL = `mailto:i@l9rw.cn?subject=${encodeURIComponent("dogeCalendar 意见反馈")}`;

function useVisibleToday() {
  return dateKey(useVisibleDate("day"));
}

function useAppearanceEffect() {
  const theme = useSettingsStore((state) => state.theme);
  const appearance = useSettingsStore((state) => state.appearance);
  const language = useSettingsStore((state) => state.language);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);

  useEffect(() => {
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    const onVisibility = () => { if (!document.hidden) setSystemDark(mql.matches); };
    const onFocus = () => setSystemDark(mql.matches);
    mql.addEventListener("change", handler);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    return () => {
      mql.removeEventListener("change", handler);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  const { dark } = effectiveAppearance(theme, systemDark, appearance);
  useEffect(() => {
    applyAppearance(theme, systemDark, appearance);
  }, [theme, systemDark, appearance]);
  useEffect(() => {
    document.documentElement.dataset.lang = resolveLanguage(language);
  }, [language]);

  return { dark, systemDark };
}

function weekdayKeys() {
  return ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
}

function orderedWeekdays(weekStart: number) {
  const keys = weekdayKeys();
  return Array.from({ length: 7 }, (_, index) => (weekStart + index) % 7);
}

function startOfCalendarGrid(year: number, month: number, weekStart: number) {
  const first = new Date(year, month, 1);
  const offset = (first.getDay() - weekStart + 7) % 7;
  return new Date(year, month, 1 - offset);
}

function isoWeekOfYear(date: Date): number {
  const target = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  return Math.ceil((((target.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
}

function buildMonth(
  year: number,
  month: number,
  holidayYears: Record<number, HolidayYear>,
  weekStart: number,
  showWeekNumbers: boolean,
): CalendarDay[] {
  const start = startOfCalendarGrid(year, month, weekStart);
  const today = new Date();
  return Array.from({ length: 42 }, (_, index) => {
    const date = new Date(start);
    date.setDate(start.getDate() + index);
    const meta = getCalendarMeta(date, holidayYears);
    return {
      date,
      lunarLabel: meta.lunarDay === "初一" ? meta.lunar.slice(0, -meta.lunarDay.length) : meta.lunarDay || meta.lunar,
      label: meta.solarTerm,
      holiday: meta.holiday,
      isCurrentMonth: date.getMonth() === month,
      isToday: date.toDateString() === today.toDateString(),
      isWeekend: date.getDay() === 0 || date.getDay() === 6,
      isRest: meta.holidayStatus === "rest" || meta.holidayStatus === "holiday",
      isWorkday: meta.holidayStatus === "workday",
      holidayType: meta.holidayType,
      weekNumber: showWeekNumbers && index % 7 === 0 ? isoWeekOfYear(date) : undefined,
    };
  });
}

function CurrentDateTime() {
  const language = useSettingsStore((state) => state.language);
  const { t, inChinese } = useMemo(() => translator(language), [language]);
  const [current, setCurrent] = useState(() => new Date());

  useEffect(() => {
    const nativeWindow = "__TAURI_INTERNALS__" in window ? getCurrentWindow() : null;
    const clock = startVisibleClock({
      // AppKit can show the panel without updating WKWebView document.hidden.
      isVisible: () => nativeWindow ? nativeWindow.isVisible() : !document.hidden,
      update: setCurrent,
      schedule: (callback, delay) => window.setTimeout(callback, delay),
      cancel: (timer) => window.clearTimeout(timer),
      onError: console.error,
    });
    const refresh = () => { void clock.refresh(); };
    let disposed = false;
    let unlisten: (() => void) | undefined;
    if (nativeWindow) {
      void nativeWindow.onFocusChanged(refresh).then((dispose) => {
        if (disposed) dispose();
        else { unlisten = dispose; refresh(); }
      }).catch(console.error);
    }
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      disposed = true;
      clock.dispose();
      unlisten?.();
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, []);

  const time = [current.getHours(), current.getMinutes(), current.getSeconds()]
    .map((part) => String(part).padStart(2, "0")).join(":");
  const weekdayKey = weekdayKeys()[current.getDay()];
  const weekday = t(`weekday.full.${weekdayKey}`);

  return (
    <section className="current-datetime" aria-label={t("today")}>
      <div className="current-date">
        <span>{t("today")} · {weekday}</span>
        <strong>{current.toLocaleDateString(inChinese ? "zh-CN" : "en-US", { year: "numeric", month: "short", day: "numeric" })}</strong>
      </div>
      <time className="current-time" dateTime={`${dateKey(current)}T${time}`}>{time.slice(0, 5)}<span className="current-time-seconds">{time.slice(5)}</span></time>
    </section>
  );
}

function parseDetailDate(value: string | null) {
  return (value ? parseCivilDate(value) : null) ?? new Date();
}

function DetailCountdowns({ selectedDate, onAdd }: { selectedDate: string; onAdd: () => void }) {
  const { t, inChinese } = useTranslator();
  const countdowns = useCountdownCalendar(selectedDate, selectedDate);
  const native = "__TAURI_INTERNALS__" in window;
  return (
    <section className="detail-countdowns" aria-label={t("countdown.forDay")}>
      <div className="countdown-section-heading"><h2>{t("countdown.forDay")}</h2>
        <button type="button" className="countdown-link" disabled={!native} onClick={onAdd}>{t("countdown.newForDay")}</button>
      </div>
      {countdowns?.data?.occurrences.length ? <ul>{countdowns.data.occurrences.map((item) => {
        const date = new Date(item.target_at * 1000);
        return <li key={`${item.id}:${item.target_at}`}><time dateTime={date.toISOString()}>{date.toLocaleTimeString(inChinese ? "zh-CN" : "en-US", { hour: "2-digit", minute: "2-digit" })}</time><span>{item.title}</span></li>;
      })}</ul> : <p>{t(!native ? "countdown.nativeOnly" : countdowns?.failed ? "countdown.loadFailed" : countdowns?.data ? "countdown.noneForDay" : "countdown.loading")}</p>}
    </section>
  );
}

function DetailAlmanac({ selected, holiday }: { selected: Date; holiday?: string }) {
  const { t } = useTranslator();
  const [showHuangliDetails, setShowHuangliDetails] = useState(false);
  const [huangli, setHuangli] = useState<Huangli | null>(null);
  const hasHuangliDetails = !!(huangli?.zhushen || huangli?.taishen || huangli?.pengsheng);

  useEffect(() => {
    let active = true;
    void import("./services/huangli").then(({ getHuangli }) => {
      if (active) setHuangli(getHuangli(selected));
    });
    return () => { active = false; };
  }, [selected]);

  return (
    <section aria-label={t("modules.almanac")}>
      <div className="detail-almanac">
        <div className="detail-section"><span className="section-label">{t("almanac.yi")}</span><p>{huangli ? huangli.yi.join(" · ") : t("almanac.loading")}</p></div>
        <div className="detail-section detail-section-muted"><span className="section-label">{t("almanac.ji")}</span><p>{huangli ? huangli.ji.join(" · ") : t("almanac.loading")}</p></div>
      </div>
      <div className="huangli-meta">
        {huangli?.ganzhi && <span><i>{t("almanac.ganzhi")}</i>{huangli.ganzhi}</span>}
        {huangli?.shengxiao && <span className="huangli-zodiac"><i>{t("almanac.zodiac")}</i>{huangli.shengxiao}{hasHuangliDetails && (
          <button
            className="huangli-details-toggle"
            type="button"
            aria-label={t("almanac.details")}
            title={t("almanac.details")}
            aria-expanded={showHuangliDetails}
            aria-controls="huangli-details"
            onClick={() => setShowHuangliDetails((value) => !value)}
          >
            <svg className={showHuangliDetails ? "expanded" : ""} viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path d="m3 6 5 5 5-5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )}</span>}
        {huangli?.xingzuo && <span><i>{t("almanac.constellation")}</i>{huangli.xingzuo}</span>}
        {huangli?.jieqi && <span><i>{t("almanac.term")}</i>{huangli.jieqi}</span>}
        {holiday && <span><i>{t("almanac.festival")}</i>{holiday}</span>}
      </div>
      {hasHuangliDetails && (
        <div className="side-holiday-card" id="huangli-details" hidden={!showHuangliDetails}>
          {huangli?.zhushen && <div className="holiday-lines"><p>{t("almanac.spirit")} · {huangli.zhushen}</p></div>}
          {huangli?.taishen && <div className="holiday-lines"><p>{t("almanac.fetal")} · {huangli.taishen}</p></div>}
          {huangli?.pengsheng && <div className="holiday-lines"><p>{t("almanac.pengzu")} · {huangli.pengsheng}</p></div>}
        </div>
      )}
    </section>
  );
}

function DetailPanel() {
  const today = useVisibleToday();
  const { t, inChinese } = useTranslator();
  const modules = useSettingsStore((state) => state.modules);
  const layout = useSettingsStore((state) => state.detailModules);
  const visibleModules = layout.filter(({ id, visible }) => visible && isDetailModuleAvailable(id, modules));
  const [selected, setSelected] = useState(() => parseDetailDate(new URLSearchParams(window.location.search).get("date")));
  const selectedDate = dateKey(selected);
  const selectedMeta = getCalendarMeta(selected);
  const native = "__TAURI_INTERNALS__" in window;
  const [settingsFailed, setSettingsFailed] = useState(false);
  const openDetailSettings = async (view: "countdown" | "modules") => {
    setSettingsFailed(false);
    try { await invoke("open_detail_settings", { view, date: selectedDate }); }
    catch { setSettingsFailed(true); }
  };

  useEffect(() => {
    if (!native) return;
    let disposed = false;
    const listener = getCurrentWindow().listen<string>("detail-date-changed", (event) => {
      if (!disposed) {
        setSelected(parseDetailDate(event.payload));
        setSettingsFailed(false);
      }
    });
    return () => { disposed = true; void listener.then((dispose) => dispose()).catch(console.error); };
  }, [native]);

  return (
    <main className="aux-shell detail-panel" aria-label={t("dateDetail")}>
      <button type="button" className="popover-close detail-layout-button" disabled={!native}
        aria-label={t("modules.openSettings")} title={t("modules.openSettings")} onClick={() => void openDetailSettings("modules")}>
        <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true" focusable="false">
          <path d="M2 5h3m4 0h5M2 11h6m4 0h2" /><circle cx="7" cy="5" r="2" /><circle cx="10" cy="11" r="2" />
        </svg>
      </button>
      <button className="popover-close" onClick={() => invoke("close_aux_panel", { panel: "detail" })} aria-label={t("settings.close")}>×</button>
      <div className="detail-topline">
        <img className="detail-mascot" src="/icon.png" alt="Doge" />
        <span className="detail-title">dogeCalendar</span>
        {selectedDate === today && <span className="today-badge">{t("today")}</span>}
      </div>
      <div className="detail-date">
        <span className="detail-day">{selected.getDate()}</span>
        <div>
          <strong>{selected.toLocaleDateString(inChinese ? "zh-CN" : "en-US", { year: "numeric", month: "long" })}</strong>
          <span>{t(`weekday.full.${weekdayKeys()[selected.getDay()]}`)}</span>
        </div>
      </div>
      <div className="detail-stack">
        {visibleModules.map(({ id }) => {
          switch (id) {
            case "lunar": return <div key={id} className="detail-lunar"><span>{selectedMeta.lunar}</span><span>{t("lunar")}</span></div>;
            case "countdown": return <DetailCountdowns key={id} selectedDate={selectedDate} onAdd={() => void openDetailSettings("countdown")} />;
            case "weather": return <WeatherCard key={id} selectedDate={selectedDate} />;
            case "almanac": return <DetailAlmanac key={`${id}:${selectedDate}`} selected={selected} holiday={selectedMeta.holiday} />;
          }
        })}
        {!visibleModules.length && <p className="detail-modules-hint">{t("modules.detailEmpty")}</p>}
        {settingsFailed && <p role="alert" className="date-format-error">{t("modules.openFailed")}</p>}
      </div>
    </main>
  );
}

function AuxiliaryPanel({ panel }: { panel: "detail" | "clock" | "appearance" }) {
  const { t } = useTranslator();
  const clocksEnabled = useSettingsStore((state) => state.modules.worldClock);
  const { dark } = useAppearanceEffect();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) void invoke("close_aux_panel", { panel }).catch(console.error);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [panel]);
  if (panel === "detail") return <DetailPanel />;
  if (panel === "appearance") return <AppearancePanel dark={dark} onClose={() => void invoke("close_aux_panel", { panel }).catch(console.error)} />;
  return (
    <main className="aux-shell clock-panel" aria-label={t("worldTime")}>
      <button className="popover-close" onClick={() => void invoke("close_aux_panel", { panel }).catch(console.error)} aria-label={t("settings.close")}>×</button>
      {clocksEnabled ? <WorldClockStrip /> : <p className="settings-description">{t("modules.disabled")}</p>}
    </main>
  );
}

export function App() {
  const panel = new URLSearchParams(window.location.search).get("panel");
  if (panel === "detail" || panel === "clock" || panel === "appearance") return <AuxiliaryPanel panel={panel} />;
  return <CalendarApp />;
}

function CalendarApp() {
  const today = useVisibleToday();
  const isMac = document.documentElement.dataset.platform === "macos";
  const now = new Date();
  const { t, inChinese } = useTranslator();
  const theme = useSettingsStore((state) => state.theme);
  const calendar = useSettingsStore((state) => state.calendar);
  const modules = useSettingsStore((state) => state.modules);
  const [cursor, setCursor] = useState(() => new Date(now.getFullYear(), now.getMonth(), 1));
  const [selected, setSelected] = useState(now);
  const [view, setView] = useState<CalendarView>("month");
  const [showSettings, setShowSettings] = useState(false);
  const [settingsView, setSettingsView] = useState<"menu" | "update" | "countdown" | "modules">("menu");
  const [detailRequest, setDetailRequest] = useState<{ seq: number; date?: string }>({ seq: 0 });
  const [infoPanel, setInfoPanel] = useState<"about" | "markets" | null>(() => useSettingsStore.getState().marketPinned ? "markets" : null);
  const [feedbackFailed, setFeedbackFailed] = useState(false);
  const { currentVersion: appVersion, status: updateStatus, release: updateRelease, error: updateError,
    progress: updateProgress, cancelling: updateCancelling, controller: updates } = useUpdates();
  const [showToolbarMenu, setShowToolbarMenu] = useState(false);
  const toolbarMenu = useRef<HTMLDivElement>(null);
  const toolbarToggle = useRef<HTMLButtonElement>(null);
  const [showDateJump, setShowDateJump] = useState(false);
  const [holidayYears, setHolidayYears] = useState<Record<number, HolidayYear>>(getCachedHolidayYears);
  const wheelGesture = useRef({ lastEvent: -Infinity, delta: 0, handled: false });
  useAppearanceEffect();
  const days = useMemo(
    () => buildMonth(cursor.getFullYear(), cursor.getMonth(), holidayYears, calendar.weekStart, calendar.showWeekNumbers),
    [cursor, holidayYears, calendar.weekStart, calendar.showWeekNumbers, today],
  );

  const cursorYear = cursor.getFullYear();
  const yearMonths = useMemo(() => view === "year"
    ? Array.from({ length: 12 }, (_, month) => buildMonth(cursorYear, month, holidayYears, calendar.weekStart, false)) : [],
  [view, cursorYear, holidayYears, calendar.weekStart, today]);
  const showMonthGrid = view === "month" && !showSettings && !infoPanel;
  const countdowns = useCountdownCalendar(showMonthGrid ? dateKey(days[0].date) : today, showMonthGrid ? dateKey(days[days.length - 1].date) : today);
  const markedDates = useMemo(() => new Set(countdowns?.data?.occurrences.map((item) => dateKey(new Date(item.target_at * 1000)))), [countdowns?.data]);
  const nextEvent = countdowns?.data?.next;
  const nextEventDate = nextEvent ? new Date(nextEvent.target_at * 1000) : null;
  const nextEventText = nextEvent ? nextCountdownText(nextEvent, parseDetailDate(today), inChinese ? "zh-CN" : "en-US", t)
    : t(countdowns?.failed ? "countdown.loadFailed" : !countdowns?.data && "__TAURI_INTERNALS__" in window ? "countdown.loading" : "countdown.noNext");
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    const handleOpen = createDailyCalendarOpenHandler({
      isEnabled: () => useSettingsStore.getState().calendar.returnToTodayOnFirstOpen,
      returnToToday: (date) => {
        setSelected((current) => dateKey(current) === dateKey(date) ? current : date);
        setCursor((current) => current.getFullYear() === date.getFullYear() && current.getMonth() === date.getMonth()
          ? current : new Date(date.getFullYear(), date.getMonth(), 1));
        setView("month");
        setShowToolbarMenu(false);
        setShowDateJump(false);
      },
    });
    const onOpen = () => {
      if (!active) return;
      handleOpen();
      // Read the current persisted choice, not the value captured at startup.
      if (useSettingsStore.getState().marketPinned) {
        setShowSettings(false);
        setShowToolbarMenu(false);
        setShowDateJump(false);
        setInfoPanel("markets");
      } else {
        setInfoPanel((current) => current === "markets" ? null : current);
      }
    };
    const nativeWindow = "__TAURI_INTERNALS__" in window ? getCurrentWindow() : null;
    const onVisibility = () => { if (!document.hidden) onOpen(); };
    if (nativeWindow) {
      void nativeWindow.listen("calendar-opened", onOpen).then(async (dispose) => {
        if (!active) { dispose(); return; }
        unlisten = dispose;
        // The initial native show may precede listener registration.
        if (await nativeWindow.isVisible()) onOpen();
      }).catch(console.error);
    } else {
      onVisibility();
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      active = false;
      unlisten?.();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const needsHolidayData = calendar.showHolidays || (calendar.customYearSummary && /\{(?:workdays|restdays)\}/.test(calendar.yearSummaryTemplate));
  useEffect(() => {
    if (!modules.network || !needsHolidayData) cancelHolidayRequests();
  }, [modules.network, needsHolidayData]);
  useEffect(() => {
    if (!needsHolidayData) return;
    let active = true;
    let revision = 0;
    const nativeWindow = "__TAURI_INTERNALS__" in window ? getCurrentWindow() : null;
    const load = async () => {
      const started = ++revision;
      const visible = nativeWindow ? await nativeWindow.isVisible() : !document.hidden;
      if (!active || started !== revision || !visible) return;
      const currentYear = new Date().getFullYear();
      const visibleYears = calendar.showHolidays
        ? Array.from(new Set([currentYear, currentYear + 1, ...(view === "year" ? [cursorYear] : days.map((day) => day.date.getFullYear()))]))
        : [currentYear, currentYear + 1];
      await Promise.all(visibleYears.map((year) => fetchHolidayYear(year, modules.network)));
      if (active && started === revision) {
        // Next year's announcement can also change the currently displayed December.
        const saved = getCachedHolidayYears();
        setHolidayYears((current) => Object.keys(current).length === Object.keys(saved).length
          && Object.entries(saved).every(([year, data]) => current[Number(year)] === data) ? current : saved);
      }
    };
    const refresh = () => { void load().catch(console.error); };
    let unlisten: (() => void) | undefined;
    if (nativeWindow) {
      void nativeWindow.onFocusChanged(refresh).then((dispose) => {
        if (!active) dispose();
        else { unlisten = dispose; refresh(); }
      }).catch(console.error);
    }
    refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      ++revision;
      unlisten?.();
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
   }, [cursorYear, cursor.getMonth(), view, calendar.showHolidays, needsHolidayData, modules.network, today]);

  const checkUpdates = async () => {
    setShowToolbarMenu(false);
    setInfoPanel(null);
    setShowSettings(true);
    setSettingsView("update");
    await updates.check();
  };

  const ignoreUpdate = () => {
    if (updates.ignore()) setShowSettings(false);
  };

  const openSettings = () => {
    setInfoPanel(null);
    setDetailRequest((request) => ({ ...request, date: undefined }));
    setShowSettings(true);
    setSettingsView("menu");
  };

  const showAbout = () => {
    setShowSettings(false);
    setShowToolbarMenu(false);
    setFeedbackFailed(false);
    setInfoPanel("about");
  };

  const moveMonth = (offset: number) => {
    setCursor((value) => {
      const next = new Date(value.getFullYear(), value.getMonth() + offset, 1);
      return next.getFullYear() >= 1900 && next.getFullYear() <= 2100 ? next : value;
    });
  };

  const moveYear = (offset: number) => {
    setCursor((value) => new Date(Math.max(1900, Math.min(2100, value.getFullYear() + offset)), value.getMonth(), 1));
  };

  const selectDate = (date: Date) => {
    if (date.getFullYear() < 1900 || date.getFullYear() > 2100) return;
    setSelected(date);
    setCursor((current) => current.getFullYear() === date.getFullYear() && current.getMonth() === date.getMonth()
      ? current : new Date(date.getFullYear(), date.getMonth(), 1));
    void invoke("open_aux_panel", { panel: "detail", date: dateKey(date) });
  };

  const openDateJump = () => {
    setShowDateJump(true);
    setShowToolbarMenu(false);
  };

  const openAppearance = async () => {
    await invoke("open_aux_panel", { panel: "appearance" });
    setShowSettings(false);
    setInfoPanel(null);
    setShowToolbarMenu(false);
  };

  const jumpToDate = (date: Date) => {
    setView("month");
    selectDate(date);
    setShowDateJump(false);
  };

  useEffect(() => {
    if (!showToolbarMenu) return;
    const items = toolbarMenu.current?.querySelectorAll<HTMLButtonElement>("[role='menuitem']");
    items?.forEach((item, index) => { item.tabIndex = index === 0 ? 0 : -1; });
    items?.[0]?.focus();
  }, [showToolbarMenu]);

  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      if (showToolbarMenu) { setShowToolbarMenu(false); toolbarToggle.current?.focus(); }
      else if (showDateJump) setShowDateJump(false);
      else if (showSettings) setShowSettings(false);
      else if (infoPanel) { setInfoPanel(null); requestAnimationFrame(() => toolbarToggle.current?.focus()); }
      else if ("__TAURI_INTERNALS__" in window) void invoke("hide_calendar").catch(console.error);
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [showToolbarMenu, showDateJump, showSettings, infoPanel]);

  useEffect(() => {
    if (!calendar.keyboardShortcut) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const action = calendarKeyAction(event, showSettings || !!infoPanel || showDateJump || showToolbarMenu, target);
      if (action) event.preventDefault();
      switch (action) {
        case "jump": openDateJump(); break;
        case "previousMonth": moveMonth(-1); break;
        case "nextMonth": moveMonth(1); break;
        case "previousYear": moveYear(-1); break;
        case "nextYear": moveYear(1); break;
        case "today": selectDate(new Date()); setView("month"); break;
        default: break;
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [calendar.keyboardShortcut, showSettings, infoPanel, showDateJump, showToolbarMenu, selected]);

  const handleCalendarWheel = (event: React.WheelEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    if (showToolbarMenu || showDateJump || event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)
      || target.closest("input, select, textarea, [contenteditable='true']")) return;
    if (isMac) {
      const gesture = wheelGesture.current;
      if (event.timeStamp - gesture.lastEvent > 180) {
        gesture.delta = 0;
        gesture.handled = false;
      }
      gesture.lastEvent = event.timeStamp;
      if (gesture.handled) return;
      gesture.delta += event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1);
      if (Math.abs(gesture.delta) >= 40) {
        gesture.handled = true;
        moveMonth(gesture.delta < 0 ? -1 : 1);
      }
      return;
    }
    const gesture = wheelGesture.current;
    if (Math.abs(event.deltaX) === Math.abs(event.deltaY)) return;
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1);
    if (Math.abs(delta) < 8 || event.timeStamp - gesture.lastEvent < 160) return;
    gesture.lastEvent = event.timeStamp;
    moveMonth(delta < 0 ? -1 : 1);
  };

  const selectedKey = selected.toDateString();

  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    const listeners = [
      getCurrentWindow().listen<{ view: string; date: string | null }>("detail-settings-requested", ({ payload }) => {
        if (payload.view !== "modules" && payload.view !== "countdown") return;
        const date = payload.date && parseCivilDate(payload.date) ? payload.date : undefined;
        setDetailRequest((request) => ({ seq: request.seq + 1, date }));
        setInfoPanel(null);
        setShowToolbarMenu(false);
        setShowDateJump(false);
        setSettingsView(payload.view);
        setShowSettings(true);
      }),
      listen("taskbar-calendar-click", () => {
        setShowSettings(false);
        setInfoPanel(useSettingsStore.getState().marketPinned ? "markets" : null);
      }),
      listen("open-settings", () => {
      openSettings();
      }),
      listen("open-update", () => {
      void checkUpdates();
      }),
      listen("open-about", () => {
      showAbout();
      }),
    ];
    return () => {
      void Promise.allSettled(listeners).then((results) => {
        results.forEach((result) => {
          if (result.status === "fulfilled") result.value();
        });
      });
    };
  }, []);

  const weekdayOrder = orderedWeekdays(calendar.weekStart);
  const showLunar = calendar.showLunar;
  const showHolidays = calendar.showHolidays;
  const holidayCountdown = showHolidays ? getHolidayCountdown(parseDetailDate(today), holidayYears) : null;
  const holidaySummary = holidayCountdown
    ? t(holidayCountdown.kind === "current" ? "calendar.holidayRemaining" : "calendar.holidayCountdown")
      .replace("{name}", holidayCountdown.name).replace("{days}", String(holidayCountdown.days))
    : t("calendar.holidayPending");
  const yearSummaryTemplate = calendar.customYearSummary ? calendar.yearSummaryTemplate : t("calendar.yearRemaining");

  return (
    <main className="calendar-shell">
      {infoPanel === "markets" ? <MarketPanel onClose={() => { setInfoPanel(null); requestAnimationFrame(() => toolbarToggle.current?.focus()); }}
        onSettings={() => { openSettings(); setSettingsView("modules"); }} /> : infoPanel === "about" ? (
        <section className="settings-panel info-panel" aria-label={t("settings.about")}>
          <div className="settings-header">
            <div><h2>{t("settings.about")}</h2></div>
            <button className="settings-close" aria-label={t("settings.close")} onClick={() => setInfoPanel(null)}>×</button>
          </div>
          <div className="info-app"><img src="/icon.png" alt="" /><div><strong>dogeCalendar</strong><span>{t("update.currentVersion")} {appVersion || "…"}</span></div></div>
          <p className="settings-description">{t("about.tagline")}</p>
          <div className="info-actions">
            <button className="info-button primary" onClick={() => void checkUpdates()}>{t("update.checkNow")}</button>
            <button className="info-button" onClick={() => void openUrl(REPOSITORY_URL)}>{t("about.repo")}</button>
            <button className="info-button" type="button" onClick={() => {
              setFeedbackFailed(false);
              void openUrl(FEEDBACK_URL).catch(() => setFeedbackFailed(true));
            }}>{t("about.feedback")}</button>
          </div>
          {feedbackFailed && <p className="date-format-error" role="alert">{t("about.feedbackFailed")}</p>}
        </section>
      ) : showSettings ? (
        <SettingsPanel
          key={detailRequest.seq}
          onClose={() => setShowSettings(false)}
          onOpenAppearance={openAppearance}
          onCheckUpdates={() => void checkUpdates()}
          onIgnoreVersion={ignoreUpdate}
          onInstallUpdate={() => void updates.install()}
          onCancelUpdate={() => void updates.cancel()}
          appVersion={appVersion}
          updateStatus={updateStatus}
          updateRelease={updateRelease}
          updateError={updateError}
          updateProgress={updateProgress}
          updateCancelling={updateCancelling}
          initialView={settingsView}
          holidayYears={holidayYears}
          previewDate={detailRequest.date ?? dateKey(selected)}
          countdownDate={settingsView === "countdown" ? detailRequest.date : undefined}
          nextEvent={nextEventText}
        />
       ) : <><StorageNotice /><CurrentDateTime /><div className="calendar-layout">
        <section className="calendar-area" aria-label={t("settings.calendar")}>
        <header className="calendar-header">
          <div className="month-control">
            <button aria-label={t("calendar.previousMonth")} title={t("calendar.previousMonth")} onClick={() => moveMonth(-1)}>
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
                <path d="m10 4-4 4 4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <select
              className="calendar-select"
              aria-label={t("settings.calendar")}
              value={cursor.getMonth()}
              onChange={(event) => setCursor(new Date(cursor.getFullYear(), Number(event.target.value), 1))}
            >
               {Array.from({ length: 12 }, (_, month) => <option key={month} value={month}>{new Date(2026, month, 1).toLocaleDateString(inChinese ? "zh-CN" : "en-US", { month: "short" })}</option>)}
            </select>
            <button aria-label={t("calendar.nextMonth")} title={t("calendar.nextMonth")} onClick={() => moveMonth(1)}>
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
                <path d="m6 4 4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </div>
          <select
            className="calendar-select calendar-select-year"
            aria-label={t("settings.calendar")}
            value={cursor.getFullYear()}
            onChange={(event) => setCursor(new Date(Number(event.target.value), cursor.getMonth(), 1))}
          >
            {Array.from({ length: 201 }, (_, offset) => {
              const year = 1900 + offset;
               return <option key={year} value={year}>{year}{inChinese ? "年" : ""}</option>;
            })}
          </select>
          <div className="calendar-toolbar">
            <HeaderWeather />
            <button
              className="toolbar-icon"
              aria-label={t("today")}
              title={t("today")}
              onClick={() => { selectDate(new Date()); setView("month"); }}
            >
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                <circle cx="12" cy="12" r="4.2" fill="currentColor" />
                <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="1.6" />
                <path d="M12 1.6v3.2M12 19.2v3.2M1.6 12h3.2M19.2 12h3.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
            </button>
            <button
              className="toolbar-icon toolbar-menu-toggle"
              ref={toolbarToggle}
              aria-label={t("menu.about")}
              title={t("menu.about")}
              aria-haspopup="menu"
              aria-expanded={showToolbarMenu}
              aria-controls={showToolbarMenu ? "calendar-toolbar-menu" : undefined}
              onKeyDown={(event) => {
                if (!event.nativeEvent.isComposing && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                  event.preventDefault(); setShowToolbarMenu(true);
                }
              }}
              onClick={() => setShowToolbarMenu((value) => !value)}
            >
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                <circle cx="5" cy="12" r="1.7" fill="currentColor" />
                <circle cx="12" cy="12" r="1.7" fill="currentColor" />
                <circle cx="19" cy="12" r="1.7" fill="currentColor" />
              </svg>
            </button>
            {showToolbarMenu && (
              <>
                <button
                  className="toolbar-menu-overlay"
                  aria-hidden="true"
                  tabIndex={-1}
                  onClick={() => { setShowToolbarMenu(false); toolbarToggle.current?.focus(); }}
                />
                <div className="toolbar-menu" id="calendar-toolbar-menu" role="menu" ref={toolbarMenu} onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Escape" || event.key === "Tab") {
                    if (event.key === "Escape") event.preventDefault();
                    setShowToolbarMenu(false); toolbarToggle.current?.focus(); return;
                  }
                  const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role='menuitem']:not(:disabled)"));
                  const index = menuFocusIndex(event.key, items.indexOf(document.activeElement as HTMLButtonElement), items.length);
                  if (index !== null) {
                    event.preventDefault(); items.forEach((item, i) => { item.tabIndex = i === index ? 0 : -1; }); items[index].focus();
                  }
                }}>
                  <button role="menuitem" className="toolbar-menu-item" onClick={() => { setShowToolbarMenu(false); setInfoPanel("markets"); }}>
                    <svg className="toolbar-menu-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3v18h18M6 15l4-5 4 3 7-8" /></svg>
                    <span>{t("markets.title")}</span>
                  </button>
                  {modules.worldClock && <button
                    role="menuitem"
                    className="toolbar-menu-item"
                    onClick={() => { void invoke("open_aux_panel", { panel: "clock" }); setShowToolbarMenu(false); }}
                  >
                    <svg className="toolbar-menu-icon" viewBox="0 0 24 24" aria-hidden="true">
                      <circle cx="12" cy="12" r="9" />
                      <ellipse cx="12" cy="12" rx="4" ry="9" />
                      <path d="M3 12h18M5 6.5h14M5 17.5h14" />
                    </svg>
                    <span>{t("menu.worldClock")}</span>
                  </button>}
                  <button role="menuitem" className="toolbar-menu-item" onClick={() => { setView(view === "month" ? "year" : "month"); setShowToolbarMenu(false); toolbarToggle.current?.focus(); }}>
                    <svg className="toolbar-menu-icon" viewBox="0 0 24 24" aria-hidden="true">
                      {view === "month" ? <>
                        <rect x="3" y="3" width="7" height="7" rx="1.5" />
                        <rect x="14" y="3" width="7" height="7" rx="1.5" />
                        <rect x="3" y="14" width="7" height="7" rx="1.5" />
                        <rect x="14" y="14" width="7" height="7" rx="1.5" />
                      </> : <>
                        <rect x="3" y="5" width="18" height="16" rx="2" />
                        <path d="M7 3v4M17 3v4M3 11h18M8 15h2M14 15h2M8 18h2" />
                      </>}
                    </svg>
                    <span>{t(view === "month" ? "calendar.yearView" : "calendar.monthView")}</span>
                  </button>
                  <button role="menuitem" className="toolbar-menu-item" onClick={openDateJump}>
                    <svg className="toolbar-menu-icon" viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M11 21H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4M7 3v4M17 3v4M3 11h10M14 17h7M18 14l3 3-3 3" />
                    </svg>
                    <span>{t("calendar.jump")}</span>
                  </button>
                  <button role="menuitem" className="toolbar-menu-item" onClick={() => { openSettings(); setShowToolbarMenu(false); }}>
                    <svg className="toolbar-menu-icon" viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M4 3v4M4 11v10M12 3v10M12 17v4M20 3v4M20 11v10" />
                      <circle cx="4" cy="9" r="2" />
                      <circle cx="12" cy="15" r="2" />
                      <circle cx="20" cy="9" r="2" />
                    </svg>
                    <span>{t("menu.settings")}</span>
                  </button>
                  <button role="menuitem" className="toolbar-menu-item" onClick={() => { openSettings(); setSettingsView("countdown"); setShowToolbarMenu(false); }}>
                    <svg className="toolbar-menu-icon" viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M5 3h14M5 21h14M7 3v4l5 5-5 5v4M17 3v4l-5 5 5 5v4M9 6h6M9 18h6" />
                    </svg>
                    <span>{t("settings.countdown")}</span>
                  </button>
                  <button role="menuitem" className="toolbar-menu-item" onClick={() => void checkUpdates()}>
                    <span className="toolbar-menu-icon-wrap" aria-hidden="true">
                      <svg className="toolbar-menu-icon" viewBox="0 0 24 24">
                        <path d="M20 8a8.5 8.5 0 0 0-14-3L3 8M3 3v5h5M4 16a8.5 8.5 0 0 0 14 3l3-3M16 16h5v5" />
                      </svg>
                      {updateStatus === "available" && <span className="toolbar-menu-update-dot" />}
                    </span>
                    <span>{t("menu.onlineUpdate")}</span>
                  </button>
                  <button role="menuitem" className="toolbar-menu-item" onClick={showAbout}>
                    <svg className="toolbar-menu-icon" viewBox="0 0 24 24" aria-hidden="true">
                      <circle cx="12" cy="12" r="9" />
                      <path d="M12 11v6" />
                      <circle cx="12" cy="7" r="1" fill="currentColor" stroke="none" />
                    </svg>
                    <span>{t("menu.about")}</span>
                  </button>
                </div>
              </>
            )}
          </div>
        </header>

        <div className="calendar-body">
        {showDateJump && <DateJumpDialog selected={selected} holidayYears={holidayYears} t={t} onClose={() => setShowDateJump(false)} onJump={jumpToDate} />}
        {view === "month" ? (
          <div className="calendar-card" onWheel={handleCalendarWheel}>
            <div className="weekday-row">
              {weekdayOrder.map((dayIndex) => (
                <span className={dayIndex === 0 || dayIndex === 6 ? "weekend-heading" : ""} key={dayIndex}>
                  {t(`weekday.${weekdayKeys()[dayIndex]}`)}
                </span>
              ))}
            </div>
            <div className="month-grid">
               {days.map((day) => {
                 const selectedDay = selectedKey === day.date.toDateString();
                 const hasCountdown = markedDates.has(dateKey(day.date));
                return (
                  <button
                    className={`day-cell ${day.isCurrentMonth ? "" : "muted"} ${day.isWeekend ? "weekend" : ""} ${selectedDay ? "selected" : ""} ${day.isToday ? "today" : ""} ${showHolidays && day.isRest ? "holiday-cell" : ""} ${showHolidays && day.isWorkday ? "workday-cell" : ""}`}
                     key={day.date.toISOString()}
                     aria-label={`${day.date.toLocaleDateString(inChinese ? "zh-CN" : "en-US", { year: "numeric", month: "long", day: "numeric", weekday: "long" })}${showHolidays && day.isWorkday ? ` ${t("calendar.work")}` : ""}${showHolidays && day.isRest ? ` ${t("calendar.rest")}` : ""}${hasCountdown ? ` · ${t("countdown.hasEvents")}` : ""}`}
                    onClick={() => selectDate(day.date)}
                    title={`${dateKey(day.date)} ${day.holiday ?? day.label ?? day.lunarLabel}`}
                    aria-pressed={selectedDay}
                    aria-current={day.isToday ? "date" : undefined}
                  >
                    {day.weekNumber !== undefined && <b className="week-mark">{t("week")}{day.weekNumber}</b>}
                     <span className="solar-day">{day.date.getDate()}{showHolidays && day.isWorkday && <b className="work-mark">{t("calendar.work")}</b>}</span>
                    <span className={`lunar-day ${showHolidays && (day.holiday || day.label) ? "special-day" : ""}`}>
                       {(showHolidays ? day.holiday : undefined) ?? (showLunar ? day.label ?? day.lunarLabel : "")}
                    </span>
                      {showHolidays && day.isRest && <b className="rest-mark">{t("calendar.rest")}</b>}
                     {hasCountdown && <i className="countdown-dot" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="year-grid" aria-label={`${cursor.getFullYear()} ${t("calendar.yearView")}`}>
             {yearMonths.map((monthDays, month) => (
              <section className="mini-month" key={month}>
                <button className="mini-month-title" onClick={() => { setCursor(new Date(cursor.getFullYear(), month, 1)); setView("month"); }}>{new Date(cursor.getFullYear(), month, 1).toLocaleDateString(inChinese ? "zh-CN" : "en-US", { month: "short" })}</button>
                <div className="mini-weekdays">{weekdayOrder.map((dayIndex) => <span key={dayIndex}>{t(`weekday.${weekdayKeys()[dayIndex]}`)}</span>)}</div>
                  <div className="mini-month-grid">{monthDays.map((day) => <button key={day.date.toISOString()} className={`${day.isCurrentMonth ? "" : "muted"} ${day.isToday ? "today" : ""} ${showHolidays && day.isRest ? "holiday-cell" : ""} ${showHolidays && day.isWorkday ? "workday-cell" : ""}`} aria-label={day.date.toLocaleDateString(inChinese ? "zh-CN" : "en-US")} title={`${dateKey(day.date)} ${day.holiday ?? ""} ${day.isRest ? t("calendar.restDay") : day.isWorkday ? t("calendar.workDay") : ""}`} onClick={() => { setView("month"); selectDate(day.date); }}>{day.date.getDate()}</button>)}</div>
              </section>
            ))}
          </div>
        )}
        {view === "year" && <p className="calendar-data-note">{t("calendar.yearLegend")}</p>}
         <div className="calendar-countdown-summary" role="status">
           {showHolidays && (holidayCountdown
             ? <button className="calendar-countdown-holiday" onClick={() => selectDate(parseDetailDate(holidayCountdown.date))} title={`${holidaySummary} · ${holidayCountdown.date}${holidayCountdown.kind === "current" ? ` · ${t("calendar.remainingIncludesToday")}` : ""}`}>{holidaySummary}</button>
             : <span>{holidaySummary}</span>)}
           {calendar.showNextCountdown && nextEventDate && !yearSummaryTemplate.includes("{nextEvent}") && (parseCivilDate(nextEventDate)
             ? <button type="button" className="calendar-countdown-holiday calendar-personal-countdown" onClick={() => selectDate(nextEventDate)} title={nextEventText}>{nextEventText}</button>
             : <span className="calendar-personal-countdown" title={nextEventText}>{nextEventText}</span>)}
           <YearSummaryText template={yearSummaryTemplate} holidayYears={holidayYears} nextEvent={nextEventText} />
         </div>
        </div>
        </section>
      </div>
      </>}
    </main>
  );
}

function useTranslator() {
  const language = useSettingsStore((state) => state.language);
  return useMemo(() => translator(language), [language]);
}

// Theme re-export for legacy references; keeps the module self-contained.
export type { Theme };
