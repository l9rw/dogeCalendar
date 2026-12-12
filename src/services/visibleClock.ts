export type ClockInterval = "second" | "minute" | "day";

type ClockSubscriber = {
  interval: ClockInterval;
  update: (date: Date) => void;
  onVisibility?: (visible: boolean) => void;
};

export function createVisibleClock(options: {
  isVisible: () => boolean | Promise<boolean>;
  schedule: (callback: () => void, delay: number) => number;
  cancel: (timer: number) => void;
  now?: () => Date;
  onError: (error: unknown) => void;
}) {
  const subscribers = new Map<ClockSubscriber, number | string | undefined>();
  let timer: number | undefined;
  let revision = 0;
  let visible = false;
  let disposed = false;
  const now = options.now ?? (() => new Date());
  const cancel = () => {
    if (timer !== undefined) options.cancel(timer);
    timer = undefined;
  };

  // One timer follows the fastest subscriber. A seconds display must not cause
  // the month grid or a minute-only summary to render every second.
  const tick = () => {
    cancel();
    if (!visible || !subscribers.size) return;
    const current = now();
    const time = current.getTime();
    let interval: ClockInterval = "day";
    for (const [subscriber, last] of subscribers) {
      if (subscriber.interval === "second") interval = "second";
      else if (subscriber.interval === "minute" && interval === "day") interval = "minute";
      const key = subscriber.interval === "day" ? current.toDateString()
        : Math.floor(time / (subscriber.interval === "minute" ? 60000 : 1000));
      if (last === key) continue;
      subscribers.set(subscriber, key);
      subscriber.update(current);
    }
    const delay = interval === "day"
      ? new Date(current.getFullYear(), current.getMonth(), current.getDate() + 1).getTime() - time + 50
      : interval === "minute" ? 60000 - time % 60000 : 1000 - time % 1000;
    timer = options.schedule(tick, delay);
  };

  // Check native visibility on window events, including hide and wake. A
  // delayed hide event must never stop the clock after the panel reopens.
  const refresh = async () => {
    if (disposed) return;
    const started = ++revision;
    visible = false;
    cancel();
    try {
      const result = await options.isVisible();
      if (disposed || started !== revision) return;
      visible = result;
      for (const subscriber of subscribers.keys()) {
        subscriber.onVisibility?.(visible);
        subscribers.set(subscriber, undefined);
      }
      tick();
    } catch (error) {
      if (!disposed && started === revision) options.onError(error);
    }
  };

  return {
    refresh,
    get size() { return subscribers.size; },
    subscribe(subscriber: ClockSubscriber) {
      subscribers.set(subscriber, undefined);
      if (visible) subscriber.onVisibility?.(true);
      tick();
      return () => {
        subscribers.delete(subscriber);
        tick();
      };
    },
    dispose() {
      disposed = true;
      ++revision;
      visible = false;
      subscribers.clear();
      cancel();
    },
  };
}
