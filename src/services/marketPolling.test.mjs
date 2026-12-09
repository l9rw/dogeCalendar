import assert from "node:assert/strict";
import test from "node:test";
import { startMarketPolling } from "./marketPolling.ts";

const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function fixture(overrides = {}) {
  const timers = new Map();
  const errors = [];
  let requests = 0;
  let id = 0;
  const poll = startMarketPolling({
    isVisible: async () => true,
    load: async () => { requests++; },
    onError: (error) => errors.push(error),
    schedule: (callback, delay) => { timers.set(++id, { callback, delay }); return id; },
    cancel: (timer) => timers.delete(timer),
    ...overrides,
  });
  return { poll, timers, errors, requests: () => requests };
}

test("visible markets load immediately and schedule one 30-second timer", async () => {
  const f = fixture();
  await settle();
  assert.equal(f.requests(), 1);
  assert.equal(f.timers.size, 1);
  assert.equal([...f.timers.values()][0].delay, 30000);
  await f.poll.refresh();
  assert.equal(f.requests(), 2);
  assert.equal(f.timers.size, 1);
  f.poll.dispose();
  assert.equal(f.timers.size, 0);
});

test("native hidden state stops requests and timers; reopening loads immediately", async () => {
  let visible = false;
  const f = fixture({ isVisible: async () => visible });
  await settle();
  assert.equal(f.requests(), 0);
  assert.equal(f.timers.size, 0);
  visible = true;
  await f.poll.refresh();
  assert.equal(f.requests(), 1);
  visible = false;
  await f.poll.refresh();
  assert.equal(f.timers.size, 0);
  assert.equal(f.requests(), 1);
  f.poll.dispose();
});

test("overlapping refreshes coalesce without overlapping requests", async () => {
  let resolve;
  let calls = 0;
  const f = fixture({ load: () => { calls++; return new Promise((done) => { resolve = done; }); } });
  await settle();
  await Promise.all([f.poll.refresh(), f.poll.refresh(), f.poll.refresh()]);
  assert.equal(calls, 1);
  resolve();
  await settle();
  assert.equal(calls, 2);
  resolve();
  await settle();
  assert.equal(f.timers.size, 1);
  f.poll.dispose();
});

test("superseded native visibility result cannot start a quote request", async () => {
  let resolve;
  let reads = 0;
  const f = fixture({ isVisible: () => ++reads === 1 ? new Promise((done) => { resolve = done; }) : false });
  await f.poll.refresh();
  resolve(true);
  await settle();
  assert.equal(f.requests(), 0);
  assert.equal(f.timers.size, 0);
  f.poll.dispose();
});

test("disposing in flight never schedules another request", async () => {
  let resolve;
  const f = fixture({ load: () => new Promise((done) => { resolve = done; }) });
  await settle();
  f.poll.dispose();
  resolve();
  await settle();
  assert.equal(f.timers.size, 0);
  await f.poll.refresh();
  assert.equal(f.timers.size, 0);
});

test("transient load failures are surfaced and retried while visible", async () => {
  const f = fixture({ load: async () => { throw new Error("offline"); } });
  await settle();
  assert.equal(f.errors.length, 1);
  assert.equal(f.timers.size, 1);
  f.poll.dispose();
});

test("transient visibility errors retry visibility before fetching", async () => {
  let broken = true;
  const f = fixture({ isVisible: async () => { if (broken) throw new Error("IPC interrupted"); return true; } });
  await settle();
  assert.equal(f.errors.length, 1);
  assert.equal(f.requests(), 0);
  assert.equal(f.timers.size, 1);
  broken = false;
  const [id, timer] = [...f.timers][0];
  f.timers.delete(id);
  timer.callback();
  await settle();
  assert.equal(f.requests(), 1);
  assert.equal(f.timers.size, 1);
  f.poll.dispose();
});
