// Every color pair the panel, the mini-HUD and the price label put together stays readable in both
// looks: text at 4.5:1 or more, bars and control edges at 3:1 or more. The colors are read from
// ui/src/style.css itself, so editing a token below its ratio fails here, without a browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const css = readFileSync(join(REPO, "ui", "src", "style.css"), "utf8");

/** The `--name: #rrggbb` colors in the first block that opens with `selector {`. */
function tokens(selector) {
  const start = css.indexOf(`${selector} {`);
  assert.notEqual(start, -1, `no ${selector} block`);
  const block = css.slice(start, css.indexOf("\n}", start));
  return Object.fromEntries([...block.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})\s*;/g)].map(([, name, hex]) => [name, hex]));
}

const light = tokens(":root");
// The Dark look changes some colors and keeps the rest (the price label's among them).
const dark = { ...light, ...tokens(':root[data-look="dark"]') };

function luminance(hex) {
  const channel = (i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function ratio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const TEXT = 4.5;
const EDGE = 3;
// [foreground, background, minimum]: what the stylesheet draws on what.
const PAIRS = [
  // Words and figures on every ground: the views, the session strip, the recent pace's band and the
  // rail.
  ...["surface", "surface-raised", "surface-pace", "rail"].flatMap((ground) => [
    ["text", ground, TEXT],
    ["text-muted", ground, TEXT],
    ["accent", ground, TEXT],
    ["exp", ground, TEXT],
    ["meso", ground, TEXT],
    ["warn", ground, TEXT],
    ["danger", ground, TEXT],
    // A control's edge, the EXP bar's fill and the switch's track.
    ["control-border", ground, EDGE],
    ["exp-bar", ground, EDGE],
  ]),
  // A potion expense in the bookkeeping, and its pale foot.
  ["expense", "surface", TEXT],
  ["text-muted", "surface-raised", TEXT],
  // Buttons and the chosen segment.
  ["on-accent", "accent", TEXT],
  ["on-accent", "accent-hover", TEXT],
  ["on-danger", "danger", TEXT],
  ["text", "button-fill", TEXT],
  ["text", "button-hover", TEXT],
  ["button-text", "button-fill", TEXT],
  ["button-text", "button-hover", TEXT],
  ["button-edge", "button-fill", EDGE],
  ["button-edge", "surface", EDGE],
  ["button-edge", "surface-raised", EDGE],
  // The tinted problem bands: the problem's words and the ink beside them.
  ["warn", "warn-tint", TEXT],
  ["text", "warn-tint", TEXT],
  ["danger", "danger-tint", TEXT],
  ["text", "danger-tint", TEXT],
  // A matched row or a selection.
  ["text", "match-tint", TEXT],
  ["text-muted", "match-tint", TEXT],
  // The EXP bar's fill against its own track.
  ["exp-bar", "bar-track", EDGE],
  // The mini-HUD's forest card, the same in both looks: its words, figures, problem bands and bar.
  ...["hud-text", "hud-muted", "hud-exp", "hud-meso", "hud-warn", "hud-danger"].map((fg) => [fg, "hud-surface", TEXT]),
  ["hud-warn", "hud-warn-tint", TEXT],
  ["hud-text", "hud-warn-tint", TEXT],
  ["hud-danger", "hud-danger-tint", TEXT],
  ["hud-text", "hud-danger-tint", TEXT],
  ["hud-meso", "hud-rule", EDGE],
  // The price label, the same in both looks.
  ["label-text", "label-surface", TEXT],
  ["label-muted", "label-surface", TEXT],
  ["label-rise", "label-surface", TEXT],
  ["label-fall", "label-surface", TEXT],
];

for (const [name, look] of [
  ["Light", light],
  ["Dark", dark],
]) {
  // Fails if a token is edited below its ratio, or renamed so a pair no longer finds it.
  test(`every color pair keeps its contrast in the ${name} look`, () => {
    const low = [];
    for (const [fg, bg, min] of PAIRS) {
      assert.ok(look[fg] && look[bg], `${fg} on ${bg}: missing from the ${name} look`);
      const r = ratio(look[fg], look[bg]);
      if (r < min) low.push(`${fg} ${look[fg]} on ${bg} ${look[bg]}: ${r.toFixed(2)}:1, needs ${min}:1`);
    }
    assert.deepEqual(low, []);
  });
}

// The check on a chosen chat color reads on every swatch, in either look. Fails if the check
// follows a look's colors again (white on the Light look's swatches), or a swatch is added that
// it can't be read on.
test("the chosen chat color's check reads on every swatch", () => {
  const main = readFileSync(join(REPO, "ui", "src", "main.ts"), "utf8");
  const list = main.slice(main.indexOf("const CHAT_COLORS"), main.indexOf("];", main.indexOf("const CHAT_COLORS")));
  const swatches = [...list.matchAll(/"(#[0-9a-f]{6})"/g)].map(([, hex]) => hex);
  assert.ok(swatches.length >= 6, "the chat colors");
  for (const look of [light, dark]) {
    for (const swatch of swatches) {
      assert.ok(ratio(look["swatch-check"], swatch) >= TEXT, `check on ${swatch}: ${ratio(look["swatch-check"], swatch).toFixed(2)}:1`);
    }
  }
});

// The mini-HUD's dark forest card stands out over bright maps, snow and sky, and its lighter edge
// outlines it over a dark cave. Fails if the card is lightened or the edge darkened below 3:1.
test("the mini-HUD's card stands out over snow and sky, and its edge over a dark cave", () => {
  for (const scene of ["#f4f8fc", "#9fd3f5"]) {
    assert.ok(ratio(light["hud-surface"], scene) >= EDGE, `card on ${scene}: ${ratio(light["hud-surface"], scene).toFixed(2)}:1`);
  }
  assert.ok(ratio(light["hud-edge"], "#1a1a22") >= EDGE, `edge over a dark cave: ${ratio(light["hud-edge"], "#1a1a22").toFixed(2)}:1`);
});
