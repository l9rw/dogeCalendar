import assert from "node:assert/strict";
import { test } from "node:test";
import { accentColors, accentPalette, DEFAULT_ACCENT } from "../data/colors.ts";

function luminance(hex) {
  return hex.slice(1).match(/../g).map((channel) => parseInt(channel, 16) / 255)
    .map((value) => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
    .reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
}

test("accent foreground remains readable for every preset and custom extremes", () => {
  for (const color of [DEFAULT_ACCENT, ...accentColors.map(({ hex }) => hex), "#ffffff", "#000000", "#ababab"]) {
    for (const dark of [false, true]) {
      const palette = accentPalette(color, dark);
      const [light, dim] = [luminance(palette.fill), luminance(palette.foreground)].sort((a, b) => b - a);
      assert.ok((light + .05) / (dim + .05) >= 4.5, color);
      assert.ok(dark ? luminance(palette.ink) >= .6 : luminance(palette.ink) <= .1, `${color}, dark=${dark}`);
    }
  }
});

test("accent foreground switches for saturated blue and yellow without losing their hue", () => {
  assert.equal(accentPalette(DEFAULT_ACCENT, false).foreground, "#ffffff");
  assert.equal(accentPalette("#FFFF00", false).foreground, "#000000");
  assert.equal(accentPalette("#ff0000", false).fill, "#e00000");
  assert.deepEqual(accentPalette("#ff7f50", true), accentPalette("#FF7F50", true));
});
