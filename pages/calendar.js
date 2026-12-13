import { holidayOverrides } from "../src/data/holidayOverrides.ts";
import { dateKey, getCalendarMeta, getHolidayCountdown } from "../src/services/calendarData.ts";
import { daysRemainingInYear, differenceInDays, parseCivilDate } from "../src/services/dateTools.ts";
import "./calendar.css";

// Keep the preview in sync with the film, independent of the viewer's time zone.
const today = new Date(2026, 8, 18, 12);
const holiday = getHolidayCountdown(today, holidayOverrides);
const remaining = daysRemainingInYear(today);
const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

export function mountCalendar(host) {
  let language = "zh";
  let platform = "windows";
  let cursor = today;
  let dates = [];
  let opener;
  const find = (selector) => host.querySelector(selector);
  const t = (zh, en) => language === "zh" ? zh : en;
  const format = (date, options) => date.toLocaleDateString(t("zh-CN", "en-US"), options);

  function showMonth(date) {
    cursor = date;
    const year = date.getFullYear();
    const month = date.getMonth();
    const first = new Date(year, month, 1);
    const start = 1 - (first.getDay() + 6) % 7;
    find(".dc-month").textContent = format(first, { year: "numeric", month: "long" });
    find(".dc-prev").disabled = !parseCivilDate(new Date(year, month - 1, 1));
    find(".dc-next").disabled = !parseCivilDate(new Date(year, month + 1, 1));
    dates = Array.from({ length: 42 }, (_, i) => new Date(year, month, start + i, 12));
    find(".dc-days").innerHTML = dates.map((day, i) => {
      if (!parseCivilDate(day)) return "<span></span>";
      const meta = getCalendarMeta(day, holidayOverrides);
      const label = meta.holiday || meta.solarTerm;
      const lunar = meta.lunarDay === "初一" ? meta.lunar.slice(0, -2) : meta.lunarDay;
      const mark = meta.holidayStatus === "rest" ? t("休", "R") : meta.holidayStatus === "workday" ? t("班", "W") : "";
      const current = dateKey(day) === dateKey(today);
      return `<button type="button" data-day="${i}" class="${day.getMonth() === month ? "" : "dc-muted"}"
        ${current ? 'aria-current="date"' : ""} tabindex="${dateKey(day) === dateKey(cursor) ? 0 : -1}"
        aria-label="${format(day, { dateStyle: "full" })} ${label || meta.lunar} ${mark}">
        ${day.getDate()}<small class="${label ? "dc-special" : ""}">${label || lunar}</small>
        ${mark ? `<b class="dc-${meta.holidayStatus}">${mark}</b>` : ""}
      </button>`;
    }).join("");
  }

  function showDetails(day, button) {
    opener = button;
    const meta = getCalendarMeta(day, holidayOverrides);
    const status = meta.holidayStatus === "rest" ? t("休假", "Day off")
      : meta.holidayStatus === "workday" ? t("补班", "Adjusted workday") : "";
    const delta = differenceInDays(today, day);
    const distance = new Intl.RelativeTimeFormat(t("zh-CN", "en-US"), { numeric: "auto" }).format(delta, "day");
    const detail = find(".dc-detail");
    detail.innerHTML = `
      <button type="button" aria-label="${t("关闭日期详情", "Close date details")}">×</button>
      <strong>${day.getDate()}</strong>
      <b>${format(day, { dateStyle: "full" })}</b>
      <span>${t("农历", "Lunar")} ${meta.lunar}</span>
      <span>${[meta.holiday, meta.solarTerm, status].filter(Boolean).join(" · ")}</span>
      <b>${distance}</b>`;
    find(".dc-face").hidden = true;
    detail.hidden = false;
    const close = find(".dc-detail button");
    close.onclick = () => {
      detail.hidden = true;
      find(".dc-face").hidden = false;
      opener.focus({ preventScroll: true });
    };
    close.focus({ preventScroll: true });
  }

  function update(options = {}) {
    language = options.language ?? language;
    platform = options.platform ?? platform;
    const weekdays = t([..."一二三四五六日"], ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
    host.innerHTML = `
      <div class="dc-calendar ${platform === "macos" ? "dc-mac" : ""}" role="group"
        aria-label="${t("日历演示，今天为 2026 年 9 月 18 日", "Calendar demo for September 18, 2026")}">
        <div class="dc-face">
          <div class="dc-clock">
            <div>${t("今天 · 星期五", "Today · Friday")}<strong>${format(today, { dateStyle: "long" })}</strong></div>
            <time datetime="09:41:00">09:41<small>:00</small></time>
          </div>
          <div class="dc-tools">
            <button type="button" class="dc-prev" aria-label="${t("上个月", "Previous month")}">‹</button>
            <strong class="dc-month" aria-live="polite"></strong>
            <button type="button" class="dc-next" aria-label="${t("下个月", "Next month")}">›</button>
            <button type="button" class="dc-today">${t("今天", "Today")}</button>
          </div>
          <div class="dc-week">${weekdays.map((d) => `<span>${d}</span>`).join("")}</div>
          <div class="dc-days"></div>
          <div class="dc-summary">
            <button type="button">${t(`距${holiday.name}还有 ${holiday.days} 天`, `${holiday.days} days to Mid-Autumn`)}</button>
            <span>${t(`本年还剩 ${remaining} 天`, `${remaining} days left this year`)}</span>
          </div>
        </div>
        <div class="dc-detail" role="group" aria-label="${t("日期详情", "Date details")}" hidden></div>
      </div>`;
    const move = (n) => showMonth(new Date(cursor.getFullYear(), cursor.getMonth() + n, 1));
    find(".dc-prev").onclick = () => move(-1);
    find(".dc-next").onclick = () => move(1);
    find(".dc-today").onclick = () => showMonth(today);
    find(".dc-summary button").onclick = (event) => showDetails(parseCivilDate(holiday.date), event.currentTarget);
    find(".dc-days").onclick = (event) => {
      const button = event.target.closest("[data-day]");
      if (!button) return;
      find('.dc-days [tabindex="0"]').tabIndex = -1;
      button.tabIndex = 0;
      showDetails(dates[button.dataset.day], button);
    };
    find(".dc-days").onkeydown = (event) => {
      if (!offsets[event.key]) return;
      event.preventDefault();
      event.stopPropagation();
      const day = new Date(dates[event.target.dataset.day]);
      day.setDate(day.getDate() + offsets[event.key]);
      if (!parseCivilDate(day)) return;
      showMonth(day);
      find('.dc-days [tabindex="0"]').focus({ preventScroll: true });
    };
    find(".dc-detail").onkeydown = (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      find(".dc-detail button").click();
    };
    showMonth(cursor);
  }

  update();
  return { update, reset() { cursor = today; update(); } };
}
