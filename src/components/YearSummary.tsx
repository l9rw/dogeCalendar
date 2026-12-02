import { useMemo, useRef } from "react";
import { useSettingsStore } from "../stores/settingsStore";
import { translator } from "../data/i18n";
import { dateKey, type HolidayYears } from "../services/calendarData";
import { formatYearSummary, remainingYearDays, YEAR_SUMMARY_PARAMETERS, yearSummaryUsesClock } from "../services/yearSummary";
import { useVisibleDate } from "../hooks/useVisibleDate";

export function YearSummaryText({ template, holidayYears, nextEvent, preview = false }: { template: string; holidayYears: HolidayYears; nextEvent: string; preview?: boolean }) {
  const language = useSettingsStore((state) => state.language);
  const { t, inChinese } = translator(language);
  const current = useVisibleDate(yearSummaryUsesClock(template) ? "second" : "day");
  const today = dateKey(current);
  const counts = useMemo(() => remainingYearDays(current, holidayYears), [today, holidayYears]);
  const text = formatYearSummary(template, current, counts, inChinese ? "zh-CN" : "en-US", t("calendar.summaryUnavailable"), nextEvent);
  const hasDayCounts = /\{(?:days|workdays|restdays)\}/.test(template);
  const missingArrangements = /\{(?:workdays|restdays)\}/.test(template) && counts.workdays === null;
  const title = [text, hasDayCounts ? t("calendar.remainingExcludesToday") : "", missingArrangements ? t("calendar.summaryMissingData") : ""].filter(Boolean).join(" · ");
  return <span className={preview ? "year-summary-preview" : "calendar-year-summary"} title={title}>{text || (preview ? t("calendar.summaryEmpty") : "")}</span>;
}

export function YearSummarySettings({ holidayYears, nextEvent }: { holidayYears: HolidayYears; nextEvent: string }) {
  const calendar = useSettingsStore((state) => state.calendar);
  const setCalendarPref = useSettingsStore((state) => state.setCalendarPref);
  const language = useSettingsStore((state) => state.language);
  const { t } = translator(language);
  const input = useRef<HTMLTextAreaElement>(null);
  const template = calendar.customYearSummary ? calendar.yearSummaryTemplate : t("calendar.yearRemaining");
  const insert = (parameter: string) => {
    const field = input.current;
    const start = field?.selectionStart ?? template.length;
    const end = field?.selectionEnd ?? start;
    if (template.length - (end - start) + parameter.length > 240) return;
    setCalendarPref("yearSummaryTemplate", template.slice(0, start) + parameter + template.slice(end));
    requestAnimationFrame(() => {
      field?.focus();
      field?.setSelectionRange(start + parameter.length, start + parameter.length);
    });
  };
  return <div className="year-summary-settings">
    <div className="settings-toggle-row">
      <span className="toggle-label">{t("calendar.customYearSummary")}</span>
      <button type="button" className="settings-toggle" role="switch" aria-checked={calendar.customYearSummary} aria-label={t("calendar.customYearSummary")} onClick={() => {
        if (!calendar.customYearSummary && !calendar.yearSummaryTemplate) setCalendarPref("yearSummaryTemplate", t("calendar.yearRemaining"));
        setCalendarPref("customYearSummary", !calendar.customYearSummary);
      }} />
    </div>
    {calendar.customYearSummary && <>
      <label htmlFor="year-summary-template">{t("calendar.summaryTemplate")}</label>
      <textarea id="year-summary-template" ref={input} className="year-summary-input" rows={3} maxLength={240} value={calendar.yearSummaryTemplate} aria-describedby="year-summary-help" onChange={(event) => setCalendarPref("yearSummaryTemplate", event.target.value)} />
      <div className="year-summary-parameters">
        {YEAR_SUMMARY_PARAMETERS.map(([parameter, key]) => <button type="button" className="info-button" key={parameter} title={parameter} onClick={() => insert(parameter)}>{t(`calendar.summaryParameter.${key}`)}</button>)}
      </div>
      <p className="settings-description" id="year-summary-help">{t("calendar.summaryHelp")}</p>
      <details className="year-summary-help">
        <summary>{t("calendar.summaryParameters")}</summary>
        {YEAR_SUMMARY_PARAMETERS.map(([parameter, key]) => <p key={parameter}><code>{parameter}</code> {t(`calendar.summaryParameter.${key}`)}</p>)}
        <p>{t("calendar.summaryFormats")}</p>
      </details>
    </>}
    <div className="year-summary-preview-box">
      <span>{t("calendar.summaryPreview")}</span>
      <YearSummaryText template={template} holidayYears={holidayYears} nextEvent={nextEvent} preview />
    </div>
    <p className="settings-description">{t("calendar.summaryCountingHint")}</p>
  </div>;
}
