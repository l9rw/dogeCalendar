import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { startVisibleClock } from "../services/visibleClock";

export function useVisibleDate(interval: "second" | "day" = "day") {
  const [current, setCurrent] = useState(() => new Date());
  useEffect(() => {
    const nativeWindow = "__TAURI_INTERNALS__" in window ? getCurrentWindow() : null;
    const clock = startVisibleClock({
      isVisible: () => nativeWindow ? nativeWindow.isVisible() : !document.hidden,
      update: setCurrent,
      schedule: (callback, delay) => window.setTimeout(callback, delay),
      cancel: (timer) => window.clearTimeout(timer),
      interval,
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
  }, [interval]);
  return current;
}
