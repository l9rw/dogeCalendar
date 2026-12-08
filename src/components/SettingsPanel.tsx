import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useSettingsStore, syncRuntimePreferences } from "../stores/settingsStore";
import { useInfoStore } from "../stores/infoStore";
import { translator, type Language } from "../data/i18n";
import { autostartApi, locationApi, type LocationCandidate, type UpdateStatus, type UpdateCheck, type UpdateProgress } from "../services/ipc";
import { StorageNotice } from "./StorageNotice";
import { CountdownSettings } from "./CountdownSettings";
import { YearSummarySettings } from "./YearSummary";
import { GlobalShortcutSettings } from "./GlobalShortcutSettings";
import type { HolidayYears } from "../services/calendarData";
import { isDetailModuleAvailable, type DetailModuleId } from "../services/modulePreferences";

type MenuBarStyle = "calendar" | "date" | "weekday_date";
type View = "menu" | "calendar" | "language" | "menubar" | "taskbarDate" | "location" | "update" | "modules" | "countdown";

type SettingsIconName = Exclude<View, "menu"> | "appearance" | "settings" | "launch" | "back";

function SettingsIcon({ name }: { name: SettingsIconName }) {
  const paths: Record<SettingsIconName, string> = {
    settings: "M4 3v4M4 11v10M12 3v10M12 17v4M20 3v4M20 11v10M6 9a2 2 0 1 1-4 0 2 2 0 0 1 4 0M14 15a2 2 0 1 1-4 0 2 2 0 0 1 4 0M22 9a2 2 0 1 1-4 0 2 2 0 0 1 4 0",
    appearance: "M14 3h7v7M21 3 11 13l-3-3L18 3M11 13c1 4-2 8-8 8 2-2 0-5 3-7 2-1 3-1 5-1Z",
    calendar: "M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM7 3v4M17 3v4M3 11h18M8 15h2M14 15h2M8 18h2",
    countdown: "M5 3h14M5 21h14M7 3v4l5 5-5 5v4M17 3v4l-5 5 5 5v4M9 6h6M9 18h6",
    modules: "M3 3h7v7H3ZM14 3h7v7h-7ZM3 14h7v7H3ZM14 17.5h7M17.5 14v7",
    language: "M3 5h12M9 3v2M5 5c0 5 3 8 8 10M13 5c0 5-3 8-8 10M13 21l4-11 4 11M14.5 17h5",
    menubar: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM3 9h18M15 6.5h3",
    taskbarDate: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM3 15h18M15 17.5h3M8 11V7M6 9h4",
    location: "M19 10c0 5-7 11-7 11S5 15 5 10a7 7 0 1 1 14 0ZM15 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
    update: "M20 8a8.5 8.5 0 0 0-14-3L3 8M3 3v5h5M4 16a8.5 8.5 0 0 0 14 3l3-3M16 16h5v5",
    launch: "M12 3v9M6 5a9 9 0 1 0 12 0",
    back: "M15 5l-7 7 7 7",
  };
  return <svg className="settings-icon" viewBox="0 0 24 24" aria-hidden="true"><path d={paths[name]} /></svg>;
}

const DATE_TEMPLATES = [
  ["yyyy/M/d", "简洁", "2026/9/28"],
  ["yyyy-MM-dd", "标准", "2026-09-28"],
  ["yyyy年M月d日", "中文", "2026年9月28日"],
  ["M月d日 dddd", "日期 + 星期", "9月28日 星期一"],
] as const;

const DETAIL_MODULE_LABELS: Record<DetailModuleId, string> = {
  lunar: "calendar.lunarDate",
  countdown: "countdown.forDay",
  weather: "modules.weather",
  almanac: "modules.almanac",
};

function Toggle({
  checked,
  onChange,
  disabled,
  label,
  children,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  label: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="settings-toggle-row">
      <span className="toggle-label">{label}</span>
      {children}
      <button
        type="button"
        className="settings-toggle"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => !disabled && onChange(!checked)}
      />
    </div>
  );
}

function NavRow({
  icon,
  label,
  value,
  onClick,
  children,
}: {
  icon: SettingsIconName;
  label: string;
  value?: string;
  onClick?: () => void;
  children?: React.ReactNode;
}) {
  return (
    <button className="settings-nav-row" onClick={onClick} type="button">
      <SettingsIcon name={icon} />
      <span className="nav-label">{label}</span>
      {value && <span className="nav-value">{value}</span>}
      {children}
      {onClick && <span className="nav-arrow" aria-hidden="true">›</span>}
    </button>
  );
}

export function SettingsPanel({
  onClose,
  onOpenAppearance,
  onCheckUpdates,
  onIgnoreVersion,
  onInstallUpdate,
  onCancelUpdate,
  appVersion,
  updateStatus,
  updateRelease,
  updateError,
  updateProgress,
  updateCancelling,
  initialView,
  holidayYears,
  previewDate,
  countdownDate,
  nextEvent,
}: {
  onClose: () => void;
  onOpenAppearance: () => Promise<void>;
  onCheckUpdates: () => void;
  onIgnoreVersion: () => void;
  onInstallUpdate: () => void;
  onCancelUpdate: () => void;
  appVersion: string;
  updateStatus: UpdateStatus;
  updateRelease: UpdateCheck["release"];
  updateError: string;
  updateProgress: UpdateProgress | null;
  updateCancelling: boolean;
  initialView?: "menu" | "update" | "countdown" | "modules";
  holidayYears: HolidayYears;
  previewDate: string;
  countdownDate?: string;
  nextEvent: string;
}) {
  const isMac = document.documentElement.dataset.platform === "macos";
  const isWindows = document.documentElement.dataset.platform === "windows";
  const store = useSettingsStore();
  const { t, inChinese } = useMemo(() => translator(store.language), [store.language]);
  const [view, setView] = useState<View>(initialView ?? "menu");
  useEffect(() => { setView(initialView ?? "menu"); }, [initialView]);
  const [previewFailed, setPreviewFailed] = useState(false);
  useEffect(() => {
    if (view !== "modules" || !("__TAURI_INTERNALS__" in window)) return;
    let active = true;
    let pending = false;
    const showPreview = async () => {
      if (!active || pending) return;
      pending = true;
      try {
        await invoke("open_aux_panel", { panel: "detail", date: previewDate, preview: true });
        if (active) setPreviewFailed(false);
      } catch (error) {
        if (active) { console.error(error); setPreviewFailed(true); }
      } finally { pending = false; }
    };
    // A hidden main window can reopen on this same page without remounting it.
    const listener = getCurrentWindow().listen("calendar-opened", showPreview);
    void listener.then(showPreview).catch(console.error);
    return () => { active = false; void listener.then((stop) => stop()).catch(console.error); };
  }, [view, previewDate]);
  const [appVer, setAppVer] = useState(appVersion);
  const [appearanceError, setAppearanceError] = useState(false);
  const [fallbackTray, setFallbackTray] = useState(true);
  const [clockTakeover, setClockTakeover] = useState(true);
  const [entryBusy, setEntryBusy] = useState(false);
  const [trayError, setTrayError] = useState("");
  useEffect(() => {
    if (isWindows) void invoke<boolean>("fallback_tray_get").then(setFallbackTray).catch((error) => setTrayError(String(error)));
    if (isWindows) void invoke<boolean>("taskbar_clock_takeover_get").then(setClockTakeover).catch((error) => setTrayError(String(error)));
  }, [isWindows]);

  useEffect(() => {
    if (!appVersion) void getVersion().then(setAppVer).catch(console.error);
  }, [appVersion]);

  const back = () => setView("menu");

  const languageOptions: { value: Language; label: string }[] = [
    { value: "system", label: t("language.system") },
    { value: "zh_CN", label: t("language.zh_CN") },
    { value: "en_US", label: t("language.en_US") },
  ];

  const weekStartOptions: { value: 0 | 1 | 6; label: string }[] = [
    { value: 1, label: inChinese ? "周一" : "Mon" },
    { value: 0, label: inChinese ? "周日" : "Sun" },
    { value: 6, label: inChinese ? "周六" : "Sat" },
  ];

  const [launchBusy, setLaunchBusy] = useState(false);
  const [launchError, setLaunchError] = useState("");
  useEffect(() => {
    void autostartApi.get().then((enabled) => store.hydrateLaunchAtLogin(enabled)).catch(() => store.hydrateLaunchAtLogin(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const toggleLaunch = async () => {
    setLaunchBusy(true);
    setLaunchError("");
    try {
      const next = await autostartApi.set(!store.launchAtLogin);
      store.hydrateLaunchAtLogin(next);
    } catch (error) {
      setLaunchError(String(error));
      store.hydrateLaunchAtLogin(await autostartApi.get().catch(() => false));
    } finally {
      setLaunchBusy(false);
    }
  };

  const titleKey = view === "menu" ? "settings.title"
    : view === "menubar" ? "settings.menubarStyle"
    : view === "location" ? "settings.locationWeather"
    : `settings.${view}`;

  return (
    <section className="settings-panel" aria-label={t("settings.title")}>
      <div className="settings-header">
        <div>
          <h2><SettingsIcon name={view === "menu" ? "settings" : view} />{t(titleKey)}</h2>
        </div>
        <button className="settings-close" onClick={onClose} aria-label={t("settings.close")}>×</button>
      </div>

      <StorageNotice />

      {view === "menu" ? (
        <nav className="settings-nav">
          <NavRow icon="appearance" label={t("settings.appearance")} value={t(`colorTheme.${store.appearance.colorTheme}`)} onClick={() => {
            setAppearanceError(false);
            void onOpenAppearance().catch((error) => { console.error(error); setAppearanceError(true); });
          }} />
          {appearanceError && <p className="date-format-error" role="alert">{t("appearance.openFailed")}</p>}
          <NavRow icon="calendar" label={t("settings.calendar")} onClick={() => setView("calendar")} />
          <NavRow icon="countdown" label={t("settings.countdown")} onClick={() => setView("countdown")} />
          <NavRow icon="modules" label={t("settings.modules")} onClick={() => setView("modules")} />
          <NavRow
            icon="language"
            label={t("settings.language")}
            value={store.language === "system" ? t("language.system") : store.language === "zh_CN" ? t("language.zh_CN") : t("language.en_US")}
            onClick={() => setView("language")}
          />
          {isMac && <NavRow icon="menubar" label={t("settings.menubarStyle")} onClick={() => setView("menubar")} />}
          {isWindows && <NavRow icon="taskbarDate" label={t("settings.taskbarDate")} onClick={() => setView("taskbarDate")} />}
          <NavRow icon="location" label={t("settings.locationWeather")} onClick={() => setView("location")} />
          <div className="settings-nav-row">
            <SettingsIcon name="launch" />
            <span className="nav-label">{t("settings.launchAtLogin")}</span>
            <button
              type="button"
              className="settings-toggle"
              role="switch"
              aria-checked={store.launchAtLogin}
              aria-label={t("settings.launchAtLogin")}
              disabled={launchBusy}
              onClick={() => void toggleLaunch()}
            />
          </div>
          {launchError && <p className="date-format-error" role="alert">{launchError}</p>}
        </nav>
      ) : view === "calendar" ? (
        <>
          <BackRow onBack={back} />
          <YearSummarySettings holidayYears={holidayYears} nextEvent={nextEvent} />
          <div className="settings-divider" />
          <div className="settings-section">
            <span className="section-label">{t("calendar.startWeekOn")}</span>
            <select
              className="settings-select"
              value={store.calendar.weekStart}
              onChange={(event) => store.setCalendarPref("weekStart", Number(event.target.value) as 0 | 1 | 6)}
            >
              {weekStartOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </div>
          <div className="settings-divider" />
          <Toggle label={t("calendar.showLunar")} checked={store.calendar.showLunar} onChange={(value) => store.setCalendarPref("showLunar", value)} />
          <Toggle label={t("calendar.showHolidays")} checked={store.calendar.showHolidays} onChange={(value) => store.setCalendarPref("showHolidays", value)} />
          <Toggle label={t("countdown.showNext")} checked={store.calendar.showNextCountdown} onChange={(value) => store.setCalendarPref("showNextCountdown", value)} />
          <Toggle label={t("calendar.showWeekNumbers")} checked={store.calendar.showWeekNumbers} onChange={(value) => store.setCalendarPref("showWeekNumbers", value)} />
          <Toggle label={t("calendar.returnToTodayOnFirstOpen")} checked={store.calendar.returnToTodayOnFirstOpen} onChange={(value) => store.setCalendarPref("returnToTodayOnFirstOpen", value)} />
          <p className="settings-description">{t("calendar.returnToTodayOnFirstOpenHint")}</p>
          <Toggle label={t("calendar.keyboardShortcut")} checked={store.calendar.keyboardShortcut} onChange={(value) => store.setCalendarPref("keyboardShortcut", value)} />
          <GlobalShortcutSettings />
        </>
      ) : view === "countdown" ? (
        <>
          <BackRow onBack={back} />
          <CountdownSettings initialDate={countdownDate} />
        </>
      ) : view === "modules" ? (
        <>
          <BackRow onBack={back} />
          <section aria-labelledby="detail-layout-title">
            <h3 className="module-settings-title" id="detail-layout-title">{t("modules.detailLayout")}</h3>
            <p className="settings-description">{t("modules.detailLayoutHint")}</p>
            {previewFailed && <p className="date-format-error" role="alert">{t("modules.previewFailed")}</p>}
            <ol className="detail-module-list">
              {store.detailModules.map(({ id, visible }, index) => {
                const label = t(DETAIL_MODULE_LABELS[id]);
                const available = isDetailModuleAvailable(id, store.modules);
                const up = t("modules.moveUp").replace("{name}", label);
                const down = t("modules.moveDown").replace("{name}", label);
                return <li key={id}>
                  <Toggle label={label} checked={available && visible} disabled={!available} onChange={(value) => store.setDetailModuleVisible(id, value)}>
                    <div className="detail-module-moves">
                      <button type="button" className="info-button" disabled={index === 0} aria-label={up} title={up} onClick={() => store.moveDetailModule(id, -1)}>↑</button>
                      <button type="button" className="info-button" disabled={index === store.detailModules.length - 1} aria-label={down} title={down} onClick={() => store.moveDetailModule(id, 1)}>↓</button>
                    </div>
                  </Toggle>
                </li>;
              })}
            </ol>
          </section>
          <h3 className="module-settings-title">{t("modules.appModules")}</h3>
          <p className="settings-description">{t("modules.lightweight")}</p>
          <Toggle label={t("modules.weather")} checked={store.modules.weather} onChange={(value) => store.setModulePref("weather", value)} />
          <Toggle label={t("modules.worldClock")} checked={store.modules.worldClock} onChange={(value) => store.setModulePref("worldClock", value)} />
          <Toggle label={t("modules.almanac")} checked={store.modules.almanac} onChange={(value) => store.setModulePref("almanac", value)} />
          <Toggle label={t("modules.network")} checked={store.modules.network} onChange={(value) => store.setModulePref("network", value)} />
          <p className="settings-description">{t("modules.privacy")}</p>
          {isWindows && <>
            <Toggle label={t("modules.clockTakeover")} checked={clockTakeover} disabled={entryBusy} onChange={(enabled) => {
              setEntryBusy(true);
              void invoke<boolean>("taskbar_clock_takeover_set", { enabled }).then((value) => { setClockTakeover(value); setTrayError(""); }).catch((error) => setTrayError(String(error))).finally(() => setEntryBusy(false));
            }} />
            <Toggle label={t("modules.fallbackTray")} checked={fallbackTray} disabled={entryBusy} onChange={(enabled) => {
              setEntryBusy(true);
              void invoke<boolean>("fallback_tray_set", { enabled }).then((value) => { setFallbackTray(value); setTrayError(""); }).catch((error) => setTrayError(String(error))).finally(() => setEntryBusy(false));
            }} />
            <p className="settings-description">{t("modules.entryHint")}</p>
          </>}
          {trayError && <p className="date-format-error" role="alert">{trayError}</p>}
        </>
      ) : view === "language" ? (
        <>
          <BackRow onBack={back} />
          <div className="theme-options">
            {languageOptions.map((option) => (
              <button
                key={option.value}
                className={`theme-option ${store.language === option.value ? "active" : ""}`}
                onClick={() => store.setLanguage(option.value)}
              >
                <span className="theme-label">{option.label}</span>
              </button>
            ))}
          </div>
        </>
      ) : view === "menubar" ? (
        <MenuBarSettings onBack={back} t={t} />
      ) : view === "taskbarDate" ? (
        <TaskbarDateSettings onBack={back} t={t} />
      ) : view === "location" ? (
        <LocationSettings onBack={back} t={t} onClose={onClose} />
      ) : view === "update" ? (
        <>
          <BackRow onBack={back} />
          <p className="settings-description">{t("update.currentVersion")}：{appVersion || appVer || "…"}</p>
          <Toggle label={t("update.auto")} checked={store.update.autoCheck} onChange={(value) => store.setUpdatePref("autoCheck", value)} />
          <Toggle label={t("update.beta")} checked={store.update.includeBeta} disabled={updateStatus === "installing"} onChange={(value) => store.setUpdatePref("includeBeta", value)} />
          <div className="settings-divider" />
          <div className="update-message" role="status">
            {updateStatus === "checking" && t("update.checking")}
            {updateStatus === "current" && t("update.current")}
            {updateStatus === "unreleased" && t("update.unreleased")}
            {updateStatus === "available" && updateRelease && (<><strong>{t("update.available")} v{updateRelease.version}</strong><span>{t("update.available.desc")}</span></>)}
            {updateStatus === "installing" && <>
              {t(updateProgress?.phase === "installing" ? "update.applying" : updateCancelling ? "update.cancelling" : "update.installing")}
              {updateProgress?.phase === "downloading" && <>
                <progress className="update-progress" aria-label={t("update.downloadProgress")} max={updateProgress.total ?? undefined} value={updateProgress.total ? Math.min(updateProgress.downloaded, updateProgress.total) : undefined} />
                <span>{(updateProgress.downloaded / 1_048_576).toFixed(1)} MB{updateProgress.total ? ` / ${(updateProgress.total / 1_048_576).toFixed(1)} MB` : ""}</span>
              </>}
              {updateError && <span role="alert">{updateError}</span>}
            </>}
            {updateStatus === "error" && <>{t("update.failed")}：{updateError}</>}
            {updateStatus === "idle" && t("update.idle")}
          </div>
          <div className="info-actions" style={{ marginTop: 18 }}>
            {updateStatus === "installing" ? (
              updateProgress?.phase === "installing"
                ? <button className="info-button primary" disabled>{t("update.applying")}</button>
                : <button className="info-button" disabled={updateCancelling} onClick={onCancelUpdate}>{t(updateCancelling ? "update.cancelling" : "update.cancel")}</button>
            ) : updateStatus === "available" && updateRelease ? (
              <>
                <button className="info-button primary" disabled={!store.modules.network} onClick={onInstallUpdate}>{t("update.goUpdate")}</button>
                <button className="info-button" onClick={onIgnoreVersion}>{t("update.ignore")}</button>
              </>
            ) : (
              <button className="info-button primary" disabled={updateStatus === "checking" || !store.modules.network} onClick={() => void onCheckUpdates()}>
                {updateStatus === "checking" ? t("update.checking") : t("update.recheck")}
              </button>
            )}
          </div>
        </>
      ) : null}
    </section>
  );
}

function BackRow({ onBack }: { onBack: () => void }) {
  const language = useSettingsStore((state) => state.language);
  return <button className="settings-back" onClick={onBack} style={{ marginBottom: 14 }}><SettingsIcon name="back" />{translator(language).t("settings.back")}</button>;
}

function MenuBarSettings({ onBack, t }: { onBack: () => void; t: (key: string) => string }) {
  const isMac = document.documentElement.dataset.platform === "macos";
  const [style, setStyle] = useState<MenuBarStyle>("calendar");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!isMac) return;
    void invoke<MenuBarStyle>("menu_bar_style_get").then(setStyle).catch(console.error);
  }, [isMac]);
  const options: { value: MenuBarStyle; label: string; desc: string }[] = [
    { value: "calendar", label: t("menubarStyle.calendar"), desc: t("menubarStyle.calendar.desc") },
    { value: "date", label: t("menubarStyle.date"), desc: t("menubarStyle.date.desc") },
    { value: "weekday_date", label: t("menubarStyle.weekdayDate"), desc: t("menubarStyle.weekdayDate.desc") },
  ];
  const change = async (next: MenuBarStyle) => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      await invoke("menu_bar_style_set", { style: next });
      setStyle(next);
    } catch (error) {
      setError(String(error));
    } finally { setSaving(false); }
  };
  return (
    <>
      <BackRow onBack={onBack} />
      <div className="theme-options">
        {options.map((option) => (
          <button
            key={option.value}
            className={`theme-option ${style === option.value ? "active" : ""}`}
            aria-pressed={style === option.value}
            disabled={saving}
            onClick={() => void change(option.value)}
          >
            <span className="theme-label">{option.label}</span>
            <span className="theme-desc">{option.desc}</span>
          </button>
        ))}
      </div>
    </>
  );
}

function TaskbarDateSettings({ onBack, t }: { onBack: () => void; t: (key: string) => string }) {
  const [timeFormat, setTimeFormat] = useState("");
  const [currentTime, setCurrentTime] = useState("");
  const [timePreview, setTimePreview] = useState("");
  const [timeError, setTimeError] = useState("");
  const [timeSaving, setTimeSaving] = useState(false);
  useEffect(() => {
    void invoke<string>("taskbar_time_format_get")
      .then((format) => { setTimeFormat(format); setCurrentTime(format); })
      .catch((error) => setTimeError(String(error)));
  }, []);
  useEffect(() => {
    if (!timeFormat) { setTimePreview(""); return; }
    let active = true;
    const timer = window.setTimeout(() => {
      void invoke<string>("taskbar_time_format_preview", { format: timeFormat })
        .then((value) => { if (active) { setTimePreview(value); setTimeError(""); } })
        .catch((error) => { if (active) { setTimePreview(""); setTimeError(String(error)); } });
    }, 200);
    return () => { active = false; window.clearTimeout(timer); };
  }, [timeFormat]);
  const applyTime = async () => {
    setTimeSaving(true);
    setTimeError("");
    try {
      const actual = await invoke<string>("taskbar_time_format_set", { format: timeFormat });
      setTimeFormat(actual);
      setCurrentTime(actual);
    } catch (error) {
      setTimeError(String(error));
    } finally {
      setTimeSaving(false);
    }
  };
  const [template, setTemplate] = useState("custom");
  const [custom, setCustom] = useState("");
  const [current, setCurrent] = useState("");
  const [preview, setPreview] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void invoke<string>("taskbar_date_format_get").then((format) => {
      setCurrent(format);
      setCustom(format);
      setTemplate(DATE_TEMPLATES.some(([value]) => value === format) ? format : "custom");
    }).catch((error) => setError(String(error)));
  }, []);

  const selectedFormat = template === "custom" ? custom : template;
  useEffect(() => {
    if (!selectedFormat) return;
    let active = true;
    setPreview("");
    const timer = window.setTimeout(() => {
      void invoke<string>("taskbar_date_format_preview", { format: selectedFormat })
        .then((value) => { if (active) { setPreview(value); setError(""); } })
        .catch((error) => { if (active) setError(String(error)); });
    }, 200);
    return () => { active = false; window.clearTimeout(timer); };
  }, [selectedFormat]);

  const apply = async () => {
    setSaving(true);
    setError("");
    try {
      const actual = await invoke<string>("taskbar_date_format_set", { format: selectedFormat });
      setCurrent(actual);
      if (template === "custom") setCustom(actual);
    } catch (error) {
      setError(String(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <BackRow onBack={onBack} />
      <p className="settings-description">{t("taskbarClock.description")}</p>
      <div className="settings-section">
        <label className="section-label" htmlFor="taskbar-time-format">{t("taskbarClock.timeFormat")}</label>
        <div className="date-format-options">
          {["HH:mm", "HH:mm:ss"].map((value) => (
            <button key={value} type="button" className={`theme-option ${timeFormat === value ? "active" : ""}`} onClick={() => setTimeFormat(value)}>
              <span className="theme-label">{value}</span>
            </button>
          ))}
        </div>
        <input id="taskbar-time-format" className="location-input date-format-input" value={timeFormat} maxLength={79}
          placeholder="HH:mm:ss" onChange={(event) => setTimeFormat(event.target.value)} />
        {timePreview && <p className="date-format-preview">{t("taskbarClock.preview")}：<strong>{timePreview}</strong></p>}
        {timeError && <p className="date-format-error" role="alert">{timeError}</p>}
        <button className="location-apply" disabled={timeSaving || !timeFormat || !!timeError || timeFormat === currentTime}
          onClick={() => void applyTime()}>{timeSaving ? t("settings.saving") : t("settings.applyToWindows")}</button>
      </div>
      <p className="settings-description">{t("taskbarClock.timeCodes")}</p>
      <div className="settings-divider" />
      <p className="settings-description">{t("taskbarClock.dateFormat")}</p>
      <div className="date-format-options">
        {DATE_TEMPLATES.map(([value, label, example]) => (
          <button key={value} className={`theme-option ${template === value ? "active" : ""}`} aria-pressed={template === value} onClick={() => setTemplate(value)}>
            <span className="theme-label">{label}</span><span className="theme-desc">{example}</span>
          </button>
        ))}
        <button className={`theme-option ${template === "custom" ? "active" : ""}`} aria-pressed={template === "custom"} onClick={() => setTemplate("custom")}>
          <span className="theme-label">自定义</span><span className="theme-desc">输入 Windows 日期格式</span>
        </button>
      </div>
      {template === "custom" && (
        <input className="location-input date-format-input" aria-label="自定义日期格式" placeholder="例如 yyyy/M/d dddd" value={custom} maxLength={79} onChange={(event) => setCustom(event.target.value)} />
      )}
      <p className="settings-description">{t("taskbarClock.dateCodes")}</p>
      {preview && <p className="date-format-preview">预览：<strong>{preview}</strong></p>}
      {error && <p className="date-format-error" role="alert">{error}</p>}
      <button className="location-apply" disabled={saving || !selectedFormat || selectedFormat === current} onClick={() => void apply()}>
        {saving ? t("settings.saving") : t("settings.applyToWindows")}
      </button>
    </>
  );
}

function LocationSettings({ onBack, t, onClose }: { onBack: () => void; t: (key: string) => string; onClose: () => void }) {
  const modules = useSettingsStore((state) => state.modules);
  const language = useSettingsStore((state) => state.language);
  const weatherPreferences = useSettingsStore((state) => state.weather);
  const setWeatherPref = useSettingsStore((state) => state.setWeatherPref);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<LocationCandidate[]>([]);
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [lat, setLat] = useState("");
  const [lon, setLon] = useState("");
  const [label, setLabel] = useState("");
  const setManualLocation = useInfoStore((state) => state.setManualLocation);
  const clearLocation = useInfoStore((state) => state.clearLocation);
  const clearWeatherCache = useInfoStore((state) => state.clearWeatherCache);

  return (
    <>
      <BackRow onBack={onBack} />
      <div className="settings-section">
        <label className="section-label" htmlFor="weather-temperature-unit">{t("weather.unit")}</label>
        <select id="weather-temperature-unit" className="settings-select" value={weatherPreferences.temperatureUnit}
          onChange={(event) => setWeatherPref("temperatureUnit", event.target.value === "fahrenheit" ? "fahrenheit" : "celsius")}>
          <option value="celsius">{t("weather.celsius")}</option>
          <option value="fahrenheit">{t("weather.fahrenheit")}</option>
        </select>
      </div>
      {error && <p className="date-format-error" role="alert">{error}</p>}
      <Toggle label={t("weather.showInHeader")} checked={weatherPreferences.showInHeader} onChange={(value) => setWeatherPref("showInHeader", value)} />
      <p className="settings-description">{t("weather.showInHeaderHint")}</p>
      <div className="settings-divider" />
      <form className="location-search" onSubmit={async (event) => {
        event.preventDefault();
        if (!modules.weather || !modules.network || searching) return;
        setSearching(true); setError(""); setResults([]); setSearched(false);
        try {
          await syncRuntimePreferences();
          const found = await locationApi.search(query, translator(language).inChinese ? "zh" : "en");
          if (useSettingsStore.getState().modules.network) { setResults(found); setSearched(true); }
        } catch (failure) { setError(String(failure)); }
        finally { setSearching(false); }
      }}>
        <label htmlFor="location-search">{t("location.search")}</label>
        <input id="location-search" className="location-input" value={query} minLength={2} maxLength={100} disabled={searching} onChange={(event) => { setQuery(event.target.value); setResults([]); setSearched(false); }} required />
        <button className="info-button" disabled={searching || !modules.network || !modules.weather}>{t(searching ? "location.searching" : "location.search")}</button>
      </form>
      {modules.network && modules.weather ? <div className="location-search-results">
        {searched && !results.length && <p className="settings-description">{t("location.noResults")}</p>}
        {results.map((place) => {
          const placeLabel = Array.from(new Set([place.name, place.admin1, place.country].filter(Boolean))).join(", ");
          return <button className="theme-option" key={`${place.latitude},${place.longitude}`} disabled={saving} onClick={async () => {
            setSaving(true); setError("");
            try { await setManualLocation(place.latitude, place.longitude, placeLabel.slice(0, 120)); onClose(); }
            catch (failure) { setError(String(failure)); }
            finally { setSaving(false); }
          }}>{placeLabel}</button>;
        })}
      </div> : <p className="settings-description">{t(modules.weather ? "modules.offline" : "modules.disabled")}</p>}
      <p className="settings-description">{t("location.provider")}</p>
      <details className="location-coordinates"><summary>{t("location.coordinates")}</summary>
      <p className="settings-description">{t("location.description")}</p>
      <div className="location-form">
        <input className="location-input" aria-label={t("location.latitude")} placeholder={t("location.latitude")} value={lat} onChange={(event) => setLat(event.target.value)} inputMode="decimal" />
        <input className="location-input" aria-label={t("location.longitude")} placeholder={t("location.longitude")} value={lon} onChange={(event) => setLon(event.target.value)} inputMode="decimal" />
        <input className="location-input location-input-wide" aria-label={t("location.label")} placeholder={t("location.label")} value={label} onChange={(event) => setLabel(event.target.value)} maxLength={120} />
        <button
          className="location-apply"
          disabled={saving}
          onClick={async () => {
            const latitude = Number(lat);
            const longitude = Number(lon);
            if (!lat.trim() || !lon.trim() || !Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
              setError(t("location.invalid"));
              return;
            }
            setSaving(true);
            try {
              await setManualLocation(latitude, longitude, label.trim() || t("location.custom"));
              onClose();
            } catch (failure) { setError(String(failure)); }
            finally { setSaving(false); }
          }}
        >
          {t("settings.apply")}
        </button>
      </div>
      </details>
      {error && <p className="date-format-error" role="alert">{error}</p>}
      <div className="location-actions">
        <button className="location-action" onClick={() => void clearLocation().catch((failure) => setError(String(failure)))}>{t("location.clear")}</button>
        <button className="location-action" onClick={() => void clearWeatherCache().catch((failure) => setError(String(failure)))}>{t("location.clearWeather")}</button>
      </div>
    </>
  );
}
