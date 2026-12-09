// Native visibility is authoritative: AppKit may not update document.hidden.
export function startMarketPolling(options: {
  isVisible: () => boolean | Promise<boolean>;
  load: () => Promise<void>;
  onError: (error: unknown) => void;
  schedule: (callback: () => void, delay: number) => number;
  cancel: (timer: number) => void;
}) {
  let disposed = false;
  let running = false;
  let pending = false;
  let timer: number | undefined;
  const refresh = async () => {
    if (disposed) return;
    if (timer !== undefined) options.cancel(timer);
    timer = undefined;
    if (running) { pending = true; return; }
    running = true;
    let visible = false;
    let failed = false;
    try {
      visible = await options.isVisible();
      // A newer focus/visibility event invalidates an outstanding visibility query.
      if (!disposed && !pending && visible) await options.load();
    } catch (error) {
      failed = true;
      if (!disposed) options.onError(error);
    } finally {
      running = false;
      if (!disposed) {
        if (pending) { pending = false; void refresh(); }
        else if (visible || failed) timer = options.schedule(() => { void refresh(); }, 30_000);
      }
    }
  };
  void refresh();
  return {
    refresh,
    dispose: () => {
      disposed = true;
      if (timer !== undefined) options.cancel(timer);
    },
  };
}
