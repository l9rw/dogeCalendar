import assert from "node:assert/strict";
import test from "node:test";
import { accentForeground, accentColors, colorThemes } from "../data/colors.ts";

const luminance = (hex) => hex.slice(1).match(/.{2}/g).map((value) => parseInt(value, 16) / 255)
  .map((v) => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
  .reduce((sum, value, i) => sum + value * [.2126, .7152, .0722][i], 0);

test("every built-in accent and both palette modes get readable solid-background text", () => {
  const colors = [...accentColors.map(({ hex }) => hex), ...colorThemes.flatMap((theme) => [theme.lightAccent, theme.darkAccent])];
  for (const background of colors) {
    const a = luminance(background), b = luminance(accentForeground(background));
    const contrast = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
    assert.ok(contrast >= 4.5, `${background} contrast ${contrast}`);
  }
  assert.equal(accentForeground("#FFFF00"), "#000000");
  assert.equal(accentForeground("#00FF00"), "#000000");
  assert.equal(accentForeground("#000000"), "#FFFFFF");
});
