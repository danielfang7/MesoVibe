// Every color pair the website puts together stays readable: text at 4.5:1 or more, focus rings,
// button fills and edges at 3:1 or more, on the paper, pale green and board bands, the graphite page
// of a dark system setting, and the forest bands. The colors are read from web/style.css itself, so
// editing a token below its ratio fails here, without a browser. It covers what a check of the
// rendered page can miss: hover, visited links, focus rings and the steps shown after a download.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const css = readFileSync(fileURLToPath(new URL("../web/style.css", import.meta.url)), "utf8");

/** The `--name: #rrggbb` colors in the first block that opens with `selector {`. */
function tokens(source, selector) {
  const start = source.indexOf(`${selector} {`);
  assert.notEqual(start, -1, `no ${selector} block`);
  const block = source.slice(start, source.indexOf("\n}", start));
  return Object.fromEntries([...block.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})\s*;/gi)].map(([, name, hex]) => [name, hex.toLowerCase()]));
}

const light = tokens(css, ":root");
const dark = { ...light, ...tokens(css.slice(css.indexOf("@media (prefers-color-scheme: dark)")), "  :root") };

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

// [foreground, background, minimum] on the paper, pale green and board bands (and their graphite
// twins).
const BANDS = [
  ...["page", "band", "board"].flatMap((ground) => [
    ["text", ground, TEXT],
    ["text-muted", ground, TEXT],
    ["link", ground, TEXT],
    ["visited", ground, TEXT],
    ["focus", ground, EDGE],
    ["action", ground, EDGE],
  ]),
  ["on-action", "action", TEXT],
  ["on-action", "action-hover", TEXT],
  ["text", "note-bg", TEXT],
  ["text", "tip-bg", TEXT],
  ["text", "warn-bg", TEXT],
  ["warn-edge", "warn-bg", EDGE],
];

// The forest bands look the same in both color schemes.
const INK = [
  ["on-ink", "ink-ground", TEXT],
  ["on-ink-muted", "ink-ground", TEXT],
  ["ink-link", "ink-ground", TEXT],
  ["ink-visited", "ink-ground", TEXT],
  ["ink-focus", "ink-ground", EDGE],
  ["ink-action", "ink-ground", EDGE],
  ["on-ink-action", "ink-action", TEXT],
  ["on-ink-action", "ink-action-hover", TEXT],
];

function check(colors, pairs, label) {
  const low = [];
  for (const [fg, bg, min] of pairs) {
    assert.ok(colors[fg] && colors[bg], `${label}: --${fg} or --${bg} is not a color in web/style.css`);
    const r = ratio(colors[fg], colors[bg]);
    if (r < min) low.push(`${label}: --${fg} on --${bg} is ${r.toFixed(2)}:1, needs ${min}:1`);
  }
  return low;
}

// Fails when a token edit makes text, a link, a focus ring or a button hard to see on its ground.
test("the website's colors stay readable on every ground, in both color schemes", () => {
  const low = [...check(light, BANDS, "light"), ...check(dark, BANDS, "dark"), ...check(light, INK, "ink")];
  assert.deepEqual(low, []);
});
