import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createVisibleClock, type ClockInterval } from "../services/visibleClock";

// Each WebView loads its own module and owns one set of native listeners.
function createWindowClock() {
  const nativeWindow = "__TAURI_INTERNALS__" in window ? getCurrentWindow() : null;
  const clock = createVisibleClock({
    // AppKit can show a non-key panel without changing WKWebView document.hidden.
    isVisible: () => nativeWindow ? nativeWindow.isVisible() : !document.hidden,
    schedule: (callback, delay) => window.setTimeout(callback, delay),
    cancel: (timer) => window.clearTimeout(timer),
    onError: console.error,
  });
  const refresh = () => { void clock.refresh(); };
  const listeners: Promise<() => void>[] = [];
  if (nativeWindow) {
    listeners.push(nativeWindow.onFocusChanged(refresh));
    listeners.push(nativeWindow.listen("panel-hidden", refresh));
    listeners.push(nativeWindow.listen("system-time-changed", refresh));
    listeners.push(nativeWindow.listen(nativeWindow.label === "main" ? "calendar-opened" : "panel-opened", refresh));
    if (nativeWindow.label === "detail") listeners.push(nativeWindow.listen("detail-date-changed", refresh));
  }
  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("focus", refresh);
  // Catch shows/hides that happened while native listeners were registering.
  void Promise.allSettled(listeners).then(refresh);
  return {
    clock,
    dispose() {
      clock.dispose();
      for (const listener of listeners) void listener.then((stop) => stop()).catch(console.error);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    },
  };
}

let sharedClock: ReturnType<typeof createWindowClock> | undefined;

function useClockDate(interval: ClockInterval, onVisibility?: (visible: boolean) => void) {
  const [current, setCurrent] = useState(() => new Date());
  useEffect(() => {
    sharedClock ??= createWindowClock();
    const panel = sharedClock;
    const unsubscribe = panel.clock.subscribe({ interval, update: setCurrent, onVisibility });
    return () => {
      unsubscribe();
      if (panel.clock.size === 0) {
        panel.dispose();
        sharedClock = undefined;
      }
    };
  }, [interval, onVisibility]);
  return current;
}

export function useVisibleClock(interval: ClockInterval = "day") {
  const [visible, setVisible] = useState(false);
  const current = useClockDate(interval, setVisible);
  return { current, visible };
}

export function useVisibleDate(interval: ClockInterval = "day") {
  return useClockDate(interval);
}
