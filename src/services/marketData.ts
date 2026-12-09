import type { MarketInstrument, MarketItem } from "./ipc";

export type StockExchange = "sh" | "sz" | "bj" | "hk" | "us";

export function marketSymbol(exchange: StockExchange, input: string): string | null {
  const symbol = input.trim().toUpperCase();
  if (exchange === "us") {
    return symbol.length <= 15 && /^[A-Z][A-Z0-9]*(?:\.[A-Z0-9]+)?$/.test(symbol) ? `us${symbol}` : null;
  }
  if (exchange === "hk") return /^\d{1,5}$/.test(symbol) ? `hk${symbol.padStart(5, "0")}` : null;
  return /^\d{6}$/.test(symbol) ? `${exchange}${symbol}` : null;
}

export function marketNumber(value: number | null | undefined, digits: number, locale: string, signed = false): string {
  if (value == null || !Number.isFinite(value)) return "--";
  // Normalize tiny/negative zero changes before choosing a sign.
  const rounded = Number(value.toFixed(digits)) || 0;
  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: digits, maximumFractionDigits: digits, signDisplay: signed ? "exceptZero" : "auto",
  }).format(rounded);
}

export function marketDigits(instrument: MarketInstrument): number {
  if (instrument.kind === "yield" || instrument.kind === "fx") return 4;
  return instrument.group === "hk" && instrument.kind === "stock" ? 3 : 2;
}

export function marketChange(item: MarketItem, locale: string): string {
  const change = item.quote?.change_percent;
  return change == null || !Number.isFinite(change) ? "--" : `${marketNumber(change, 2, locale, true)}%`;
}

export function marketDirection(item: MarketItem): "up" | "down" | "flat" {
  const change = item.quote?.change_percent;
  const rounded = change == null || !Number.isFinite(change) ? 0 : Number(change.toFixed(2));
  return rounded === 0 ? "flat" : rounded > 0 ? "up" : "down";
}

export function marketQuoteIsOld(item: MarketItem, now: number): boolean {
  return !!item.quote && now - item.quote.as_of > Math.max(1200, (item.instrument.delay_seconds ?? 0) + 300);
}
