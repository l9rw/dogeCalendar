import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { countdownApi, type CountdownCalendar } from "../services/countdownApi";

type Snapshot = { start: string; end: string; data?: CountdownCalendar; failed?: boolean };

export function useCountdownCalendar(start: string, end: string) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    const panel = getCurrentWindow();
    let active = true;
    let revision = 0;
    let timer: number | undefined;
    const refresh = async () => {
      const id = ++revision;
      window.clearTimeout(timer);
      try {
        if (!await panel.isVisible() || !active || id !== revision) return;
        const data = await countdownApi.calendar(start, end);
        if (!active || id !== revision) return;
        setSnapshot({ start, end, data });
        // An early reminder does not generate another change event when its target passes.
        if (data.next) {
          const delay = (data.next.target_at + 1) * 1000 - Date.now();
          timer = window.setTimeout(refresh, Math.max(1000, Math.min(delay, 2_147_483_647)));
        }
      } catch (error) {
        if (active && id === revision) { console.error(error); setSnapshot({ start, end, failed: true }); }
      }
    };
    const listeners = [
      listen("countdowns-changed", refresh),
      panel.listen(panel.label === "main" ? "calendar-opened" : "detail-date-changed", refresh),
      panel.listen("panel-hidden", refresh),
      panel.listen("system-time-changed", refresh),
      panel.onFocusChanged(refresh),
    ];
    void Promise.allSettled(listeners).then(() => { if (active) void refresh(); });
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
      for (const subscription of listeners) void subscription.then((stop) => stop()).catch(console.error);
    };
  }, [start, end]);
  return snapshot?.start === start && snapshot.end === end ? snapshot : undefined;
}
