import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { startVisibleClock } from "../services/visibleClock";

export function useVisibleClock(interval: "second" | "minute" | "day" = "day") {
  const [current, setCurrent] = useState(() => new Date());
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const nativeWindow = "__TAURI_INTERNALS__" in window ? getCurrentWindow() : null;
    const clock = startVisibleClock({
      isVisible: () => nativeWindow ? nativeWindow.isVisible() : !document.hidden,
      update: setCurrent,
      onVisibility: setVisible,
      schedule: (callback, delay) => window.setTimeout(callback, delay),
      cancel: (timer) => window.clearTimeout(timer),
      interval,
      onError: console.error,
    });
    const refresh = () => { void clock.refresh(); };
    let disposed = false;
    const listeners: Promise<() => void>[] = [];
    const disposers: (() => void)[] = [];
    if (nativeWindow) {
      listeners.push(nativeWindow.onFocusChanged(refresh));
      listeners.push(nativeWindow.listen(nativeWindow.label === "detail" ? "detail-date-changed" : "calendar-opened", refresh));
      if (nativeWindow.label !== "main") listeners.push(nativeWindow.listen("panel-opened", refresh));
      for (const listener of listeners) void listener.then((dispose) => {
        if (disposed) dispose();
        else { disposers.push(dispose); refresh(); }
      }).catch(console.error);
    }
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      disposed = true;
      clock.dispose();
      for (const dispose of disposers) dispose();
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [interval]);
  return { current, visible };
}

export function useVisibleDate(interval: "second" | "minute" | "day" = "day") {
  return useVisibleClock(interval).current;
}
