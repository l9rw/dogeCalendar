import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_MODULES, isDetailModuleAvailable, loadDetailModules, loadModulePreferences } from "./modulePreferences.ts";

test("new installations start with a local-only calendar", () => {
  assert.deepEqual(DEFAULT_MODULES, { weather: false, worldClock: false, almanac: false, network: false });
});

test("existing pre-module settings keep historical behavior", () => {
  assert.deepEqual(loadModulePreferences(undefined), { weather: true, worldClock: true, almanac: true, network: true });
});

test("existing choices are preserved and unexpected fields ignored", () => {
  assert.deepEqual(loadModulePreferences({ weather: false, network: false, almanac: true, extra: true }),
    { weather: false, worldClock: true, almanac: true, network: false });
  assert.equal(loadModulePreferences({ network: "false" }).network, true);
  assert.equal(DEFAULT_MODULES.network, false);
});

test("missing or invalid detail layouts keep the original order with countdowns hidden", () => {
  const expected = [
    { id: "lunar", visible: true }, { id: "countdown", visible: false },
    { id: "weather", visible: true }, { id: "almanac", visible: true },
  ];
  for (const value of [undefined, null, {}, "weather", [], [null, 3, { id: "unknown" }]]) {
    assert.deepEqual(loadDetailModules(value), expected);
  }
  assert.deepEqual(loadDetailModules([
    { id: "almanac", visible: false }, { id: "unknown", visible: true }, { id: "almanac", visible: true },
    { id: "countdown", visible: "true" }, { id: "lunar" },
  ]), [{ id: "almanac", visible: false }, expected[1], expected[0], expected[2]]);
});

test("detail layout respects global module switches without requiring network access", () => {
  const available = (modules) => loadDetailModules(undefined).map(({ id }) => id).filter((id) => isDetailModuleAvailable(id, modules));
  assert.deepEqual(available(DEFAULT_MODULES), ["lunar", "countdown"]);
  assert.deepEqual(available({ ...DEFAULT_MODULES, weather: true, almanac: true }), ["lunar", "countdown", "weather", "almanac"]);
});
