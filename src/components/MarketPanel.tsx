import { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { translator } from "../data/i18n";
import { marketApi, type MarketGroup, type MarketInstrument, type MarketItem, type MarketSnapshot } from "../services/ipc";
import { marketChange, marketDigits, marketDirection, marketNumber, marketQuoteIsOld, marketSymbol, type StockExchange } from "../services/marketData";
import { startMarketPolling } from "../services/marketPolling";
import { syncRuntimePreferences, useSettingsStore } from "../stores/settingsStore";

export function MarketPanel({ onClose, onSettings }: { onClose: () => void; onSettings: () => void }) {
  const language = useSettingsStore((state) => state.language);
  const network = useSettingsStore((state) => state.modules.network);
  const pinned = useSettingsStore((state) => state.marketPinned);
  const setPinned = useSettingsStore((state) => state.setMarketPinned);
  const persistenceError = useSettingsStore((state) => state.persistenceError);
  const { t, inChinese } = translator(language);
  const locale = inChinese ? "zh-CN" : "en-US";
  const native = "__TAURI_INTERNALS__" in window;
  const [watchlist, setWatchlist] = useState<MarketInstrument[] | null>(null);
  const [presets, setPresets] = useState<MarketInstrument[]>([]);
  const [snapshot, setSnapshot] = useState<MarketSnapshot | null>(null);
  const [group, setGroup] = useState<MarketGroup | "all">("all");
  const [managing, setManaging] = useState(false);
  const [exchange, setExchange] = useState<StockExchange>("sh");
  const [symbol, setSymbol] = useState("");
  const [preset, setPreset] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [configRevision, setConfigRevision] = useState(0);
  const [now, setNow] = useState(() => Date.now() / 1000);
  const refresh = useRef<(() => Promise<void>) | null>(null);
  const active = useRef(true);
  const closeButton = useRef<HTMLButtonElement>(null);
  const manageButton = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    active.current = true;
    closeButton.current?.focus();
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    if (!native) return;
    let disposed = false;
    setError(null);
    void Promise.all([marketApi.watchlist(), marketApi.presets()]).then(([items, available]) => {
      if (disposed) return;
      setWatchlist(items);
      setPresets(available);
    }).catch(() => { if (!disposed) setError("markets.loadFailed"); });
    return () => { disposed = true; };
  }, [native, configRevision]);

  const configured = watchlist !== null;
  useEffect(() => {
    if (!native || !configured) { setLoading(false); return; }
    let disposed = false;
    const nativeWindow = getCurrentWindow();
    const load = async () => {
      setLoading(true);
      try {
        await syncRuntimePreferences();
        if (disposed || useSettingsStore.getState().modules.network !== network) return;
        if (!await nativeWindow.isVisible() || disposed || useSettingsStore.getState().modules.network !== network) return;
        // Disabled networking is synchronized first; Rust then returns cache only.
        const result = await marketApi.quotes();
        if (!disposed) {
          setSnapshot(result);
          setNow(Date.now() / 1000);
          setLoadFailed(false);
        }
      } finally { if (!disposed) setLoading(false); }
    };
    const onError = () => { if (!disposed) { setLoadFailed(true); setNow(Date.now() / 1000); } };
    const poll = network ? startMarketPolling({
      isVisible: () => nativeWindow.isVisible(),
      load,
      onError,
      schedule: (callback, delay) => window.setTimeout(callback, delay),
      cancel: (timer) => window.clearTimeout(timer),
    }) : null;
    if (!network) void load().catch(onError);
    refresh.current = poll?.refresh ?? null;
    const update = () => { void (poll ? poll.refresh() : load().catch(onError)); };
    const listeners: (() => void)[] = [];
    const onOpen = () => {
      if (useSettingsStore.getState().marketPinned) setManaging(false);
      update();
    };
    for (const subscription of [
      nativeWindow.onFocusChanged(update),
      nativeWindow.listen("calendar-opened", onOpen),
      nativeWindow.listen("panel-hidden", update),
    ]) {
      void subscription.then((unlisten) => { if (disposed) unlisten(); else listeners.push(unlisten); }).catch(console.error);
    }
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    window.addEventListener("online", update);
    return () => {
      disposed = true;
      refresh.current = null;
      poll?.dispose();
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("online", update);
      for (const unlisten of listeners) unlisten();
    };
  }, [native, configured, network, revision]);

  const mutate = async (id: string | null, remove = false) => {
    if (saving) return;
    if (!id) { setError("markets.invalidSymbol"); return; }
    setSaving(true);
    setError(null);
    try {
      const items = await (remove ? marketApi.remove(id) : marketApi.add(id));
      if (!active.current) return;
      setWatchlist(items);
      setRevision((value) => value + 1);
      if (!remove) { setSymbol(""); setPreset(""); }
    } catch (cause) {
      if (active.current) setError(String(cause).includes("watchlist_full") ? "markets.full"
        : String(cause).includes("invalid_symbol") ? "markets.invalidSymbol" : "markets.saveFailed");
    } finally { if (active.current) setSaving(false); }
  };

  const quotes = new Map(snapshot?.items.map((item) => [item.instrument.id, item]));
  const items: MarketItem[] = (watchlist ?? []).map((instrument) => quotes.get(instrument.id)
    ?? { instrument, quote: null, stale: false, error: null });
  const filtered = items.filter((item) => group === "all" || item.instrument.group === group);
  const name = (instrument: MarketInstrument) => instrument.name_zh;
  const time = (seconds: number) => new Date(seconds * 1000).toLocaleString(locale, {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  });

  return <section className="market-panel" aria-label={t("markets.title")} onKeyDown={(event) => {
    if (managing && event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      setManaging(false);
      manageButton.current?.focus();
    }
  }}>
    <header className="market-header">
      <h2>{t("markets.title")}</h2>
      <div className="market-header-actions">
        <button ref={manageButton} className="info-button market-manage-toggle" type="button" aria-expanded={managing} aria-controls="market-manage"
          onClick={() => { setManaging((value) => !value); if (content.current) content.current.scrollTop = 0; }}>{t("markets.manage")}</button>
        <button className="market-icon market-refresh" type="button" disabled={!native || !network || !configured || loading}
          aria-label={t(loading ? "markets.refreshing" : "markets.refresh")} title={t(loading ? "markets.refreshing" : "markets.refresh")}
          aria-busy={loading} onClick={() => { void refresh.current?.(); }}>
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M20 8a8.5 8.5 0 0 0-14-3L3 8M3 3v5h5M4 16a8.5 8.5 0 0 0 14 3l3-3M16 16h5v5" /></svg>
        </button>
        <button className="market-icon market-pin" type="button" aria-pressed={pinned} aria-label={t(pinned ? "markets.unpin" : "markets.pin")}
          title={t(pinned ? "markets.unpin" : "markets.pin")} onClick={() => setPinned(!pinned)}>
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M8 3h8l-1 6 4 4v2H5v-2l4-4-1-6ZM12 15v6" /></svg>
        </button>
        <button ref={closeButton} className="settings-close" type="button" onClick={onClose} aria-label={t("settings.close")}>&times;</button>
      </div>
    </header>
    <nav className="market-filters" aria-label={t("markets.filter")} hidden={managing}>
      {(["all", "cn", "hk", "us", "macro"] as const).map((value) => <button key={value} type="button"
        aria-pressed={group === value} onClick={() => setGroup(value)}>{t(`markets.group.${value}`)}</button>)}
    </nav>
    <div className="market-content" ref={content}>
      {!native ? <p className="market-notice">{t("markets.nativeOnly")}</p>
        : !network && <div className="market-notice"><p>{t("markets.offline")}</p>
          <button className="countdown-link" type="button" onClick={onSettings}>{t("markets.openSettings")}</button></div>}
      {error && <p role="alert" className="market-notice">{t(error)} {watchlist === null && native &&
        <button className="countdown-link" type="button" onClick={() => setConfigRevision((value) => value + 1)}>{t("markets.retry")}</button>}</p>}
      {persistenceError && <p role="alert" className="market-notice">{t("storage.preferencesFailed")} <button className="countdown-link" type="button"
        onClick={() => useSettingsStore.getState().retryPersistence()}>{t("markets.retry")}</button></p>}
      {loadFailed && <p role="status" className="market-notice">{t("markets.fetchFailed")}</p>}
      <section className="market-manage" id="market-manage" aria-label={t("markets.manage")} hidden={!managing}>
        <div className="market-manage-heading"><h3>{t("markets.watchlist")}</h3><span>{watchlist?.length ?? 0}/30</span></div>
        <p>{t("markets.privacy")}</p>
        <form onSubmit={(event) => { event.preventDefault(); void mutate(preset); }}>
          <label htmlFor="market-preset">{t("markets.presets")}</label>
          <div className="market-form-row"><select id="market-preset" value={preset} disabled={!native || !configured || saving} onChange={(event) => setPreset(event.target.value)}>
            <option value="">{t("markets.choose")}</option>
            {presets.filter((item) => !watchlist?.some((entry) => entry.id === item.id)).map((item) => <option key={item.id} value={item.id}>{name(item)}</option>)}
          </select><button className="info-button" disabled={!preset || saving || !configured}>{t("markets.add")}</button></div>
        </form>
        <form onSubmit={(event) => { event.preventDefault(); void mutate(marketSymbol(exchange, symbol)); }}>
          <label htmlFor="market-symbol">{t("markets.symbol")}</label>
          <div className="market-form-row">
            <select aria-label={t("markets.exchange")} value={exchange} disabled={saving} onChange={(event) => setExchange(event.target.value as StockExchange)}>
              {(["sh", "sz", "bj", "hk", "us"] as const).map((value) => <option key={value} value={value}>{t(`markets.exchange.${value}`)}</option>)}
            </select>
            <input id="market-symbol" value={symbol} maxLength={15} autoComplete="off" spellCheck={false} disabled={!native || saving || !configured}
              placeholder={exchange === "us" ? "AAPL / BRK.B" : exchange === "hk" ? "00700" : exchange === "sh" ? "600519" : exchange === "sz" ? "000001" : "920047"}
              onChange={(event) => setSymbol(event.target.value)} />
            <button className="info-button" disabled={!native || !symbol.trim() || saving || !configured}>{t("markets.add")}</button>
          </div>
        </form>
        <p>{t("markets.symbolHint")}</p>
        <ul className="market-watchlist-editor">
          {items.map(({ instrument }) => <li key={instrument.id}>
            <div><strong>{name(instrument)}</strong><span>{instrument.id}</span></div>
            <button type="button" className="market-remove" disabled={saving} aria-label={`${t("markets.remove")} ${name(instrument)}`}
              onClick={() => { void mutate(instrument.id, true); }}>{t("markets.remove")}</button>
          </li>)}
        </ul>
      </section>
      {!configured && native && !error && <p role="status" className="market-notice">{t("markets.loading")}</p>}
      {configured && !(managing ? items : filtered).length && <p className="market-notice">{t(watchlist.length ? "markets.noGroup" : "markets.empty")}</p>}
      <table className="market-list" aria-label={t("markets.watchlist")} hidden={managing}>
        <colgroup><col /><col className="market-price-column" /><col className="market-change-column" /></colgroup>
        <thead><tr><th scope="col">{t("markets.name")}</th><th scope="col">{t("markets.value")}</th><th scope="col">{t("markets.dayChange")}</th></tr></thead>
        <tbody>{filtered.map((item) => {
          const { instrument, quote } = item;
          const stale = item.stale || !network || loadFailed || snapshot?.network_enabled === false;
          const old = marketQuoteIsOld(item, now);
          const direction = marketDirection(item);
          const status = !quote ? loading ? "markets.loading" : "markets.unavailable" : stale ? "markets.stale" : old ? "markets.old" : null;
          const details = [name(instrument), `${instrument.id} · ${instrument.unit}`, instrument.source,
            instrument.delay_seconds ? t("markets.delayed").replace("{minutes}", String(Math.round(instrument.delay_seconds / 60))) : t("markets.delayUnknown"),
            quote && `${t("markets.quoteTime")} ${time(quote.as_of)}`,
            quote && `${t("markets.received")} ${time(quote.received_at)}`, status && t(status)].filter(Boolean).join("\n");
          return <tr key={instrument.id} className="market-row" data-stale={stale} data-direction={direction} tabIndex={0}
            title={details} aria-describedby={`market-detail-${instrument.id}`}>
            <th scope="row" className="market-name"><span lang="zh-CN">{name(instrument)}</span><span className="sr-only" id={`market-detail-${instrument.id}`}>{details}</span></th>
            <td className="market-value">{marketNumber(quote?.price, marketDigits(instrument), locale)}{quote && instrument.kind === "yield" ? "%" : ""}</td>
            <td className="market-change">{marketChange(item, locale)}</td>
          </tr>;
        })}</tbody>
      </table>
      <footer className="market-footnote"><details><summary>{t("markets.sourceNotes")}</summary>
        <p>{t("markets.disclaimer")}</p><p>{t("markets.timeNote")}</p><p>{t("markets.definitions")}</p><p>{t("markets.license")}</p></details></footer>
    </div>
  </section>;
}
