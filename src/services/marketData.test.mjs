import assert from "node:assert/strict";
import test from "node:test";
import { marketChange, marketDigits, marketDirection, marketNumber, marketQuoteIsOld, marketSymbol } from "./marketData.ts";

test("exchange-specific symbols preserve leading zeros and avoid ambiguous A-share tickers", () => {
  assert.equal(marketSymbol("sh", "600519"), "sh600519");
  assert.equal(marketSymbol("sz", "000001"), "sz000001");
  assert.equal(marketSymbol("sh", "000001"), "sh000001");
  assert.equal(marketSymbol("bj", "920047"), "bj920047");
  assert.equal(marketSymbol("hk", "700"), "hk00700");
  assert.equal(marketSymbol("us", " aapl "), "usAAPL");
  assert.equal(marketSymbol("us", "brk.b"), "usBRK.B");
});

test("symbol inputs reject malformed codes and URL/query injection", () => {
  for (const value of ["", "60051", "6005190", "600519,sz000001", "-12345", "600.19"]) {
    assert.equal(marketSymbol("sh", value), null, value);
  }
  for (const value of ["000700", "700.HK", "https://example.com", "00700&x=1"]) {
    assert.equal(marketSymbol("hk", value), null, value);
  }
  for (const value of [".DJI", "123", "AAPL,MSFT", "A/B", "ABC..B", "A&b=1", "A".repeat(16)]) {
    assert.equal(marketSymbol("us", value), null, value);
  }
});

test("number presentation preserves negative and zero prices but never invents missing values", () => {
  assert.equal(marketNumber(null, 2, "en-US"), "--");
  assert.equal(marketNumber(undefined, 2, "en-US"), "--");
  assert.equal(marketNumber(NaN, 2, "en-US"), "--");
  assert.equal(marketNumber(Infinity, 2, "en-US"), "--");
  assert.equal(marketNumber(0, 2, "en-US"), "0.00");
  assert.equal(marketNumber(-37.63, 2, "en-US"), "-37.63");
  assert.equal(marketNumber(-0.00001, 2, "en-US", true), "0.00");
  assert.equal(marketNumber(1234.56, 2, "en-US", true), "+1,234.56");
});

test("the day-change column consistently uses relative percentages, including Treasury yields", () => {
  const item = { instrument: { kind: "yield" }, quote: { price: 4.9895, change: -0.0383, change_percent: -0.76 } };
  assert.equal(marketChange(item, "en-US"), "-0.76%");
  assert.equal(marketDigits(item.instrument), 4);
  assert.equal(marketChange({ ...item, quote: { ...item.quote, change: null } }, "en-US"), "-0.76%");
  assert.equal(marketChange({ ...item, quote: { ...item.quote, change_percent: null } }, "en-US"), "--");
  assert.equal(marketChange({ ...item, quote: null }, "en-US"), "--");
  assert.equal(marketChange({ instrument: { kind: "stock" }, quote: { change_percent: 1.38 } }, "en-US"), "+1.38%");
  assert.equal(marketDigits({ kind: "stock", group: "hk" }), 3);
  assert.equal(marketDigits({ kind: "fx" }), 4);
});

test("value and percentage direction follow the displayed daily change, not the price sign", () => {
  for (const [change_percent, direction, label] of [
    [1.38, "up", "+1.38%"], [-0.76, "down", "-0.76%"], [0, "flat", "0.00%"],
    [-0.001, "flat", "0.00%"], [0.001, "flat", "0.00%"], [null, "flat", "--"], [NaN, "flat", "--"],
  ]) {
    const item = { instrument: { kind: "commodity" }, quote: { price: -37.63, change_percent } };
    assert.equal(marketDirection(item), direction);
    assert.equal(marketChange(item, "en-US"), label);
  }
  assert.equal(marketDirection({ quote: null }), "flat");
});

test("quote age uses market timestamp rather than successful retrieval time", () => {
  const now = 1796799900;
  const item = { instrument: { delay_seconds: 900 }, quote: { as_of: now - 901, received_at: now } };
  assert.equal(marketQuoteIsOld(item, now), false);
  assert.equal(marketQuoteIsOld({ ...item, quote: { ...item.quote, as_of: now - 86400 } }, now), true);
  assert.equal(marketQuoteIsOld({ ...item, quote: null }, now), false);
});
