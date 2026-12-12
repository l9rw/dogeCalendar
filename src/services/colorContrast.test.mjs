import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { accentForeground, accentPalette, accentColors, colorThemes, DEFAULT_ACCENT } from "../data/colors.ts";

const luminance = (hex) => hex.slice(1).match(/.{2}/g).map((value) => parseInt(value, 16) / 255)
  .map((v) => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
  .reduce((sum, value, i) => sum + value * [.2126, .7152, .0722][i], 0);

test("the classic default retains its white-on-blue appearance in both modes", () => {
  const classic = colorThemes.find((theme) => theme.id === "classic");
  for (const accent of [classic.lightAccent, classic.darkAccent, DEFAULT_ACCENT.toUpperCase()]) {
    assert.equal(accentForeground(accent), "#FFFFFF");
  }
  // The original blue has 4.31:1 white contrast; it is a deliberate design
  // exception, not a claim that it meets 4.5:1 for small text.
  assert.ok(1.05 / (luminance(DEFAULT_ACCENT) + .05) >= 4.3);
});

test("other built-in accents and palette modes keep at least 4.5:1 text contrast", () => {
  const colors = [...accentColors.map(({ hex }) => hex), ...colorThemes.flatMap((theme) => [theme.lightAccent, theme.darkAccent])];
  for (const background of colors) {
    if (background.toLowerCase() === DEFAULT_ACCENT.toLowerCase()) continue;
    const a = luminance(background), b = luminance(accentForeground(background));
    const contrast = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
    assert.ok(contrast >= 4.5, `${background} contrast ${contrast}`);
  }
  assert.equal(accentForeground("#FFFF00"), "#000000");
  assert.equal(accentForeground("#00FF00"), "#000000");
  assert.equal(accentForeground("#000000"), "#FFFFFF");
});

test("week numbers and small accent labels adapt to both light and dark surfaces", () => {
  const swatches = [...accentColors.map(({ hex }) => hex), ...colorThemes.flatMap((theme) => [theme.lightAccent, theme.darkAccent])];
  for (const accent of swatches) {
    const light = accentPalette(accent, false);
    const dark = accentPalette(accent, true);
    const [low, high] = [light.foreground, light.fill].map(luminance).sort((a, b) => a - b);
    assert.ok((high + .05) / (low + .05) >= 5, accent);
    assert.equal(dark.fill, light.fill);
    assert.equal(dark.foreground, light.foreground);
    assert.ok(luminance(light.ink) <= .1 && luminance(dark.ink) >= .6, accent);
  }
});

test("switch thumbs stay white independently of text contrast on either platform", async () => {
  const css = await readFile(new URL("../styles/tokens.css", import.meta.url), "utf8");
  const thumbs = [...css.matchAll(/([^{}]*\.settings-toggle[^{}]*::after[^{}]*)\{([^{}]*)\}/g)];
  assert.ok(thumbs.length > 0);
  assert.ok(thumbs.some(([, , declarations]) => /background:\s*#fff\s*;/i.test(declarations)));
  for (const [, , declarations] of thumbs) {
    assert.doesNotMatch(declarations, /var\(--on-accent/);
    for (const [, value] of declarations.matchAll(/background(?:-color)?:\s*([^;]+);/g)) {
      assert.match(value, /^#fff(?:fff)?$/i);
    }
  }
  assert.match(css, /\.settings-toggle\[aria-checked="true"\]::after\s*\{\s*transform:\s*translateX\(18px\)/);
});
