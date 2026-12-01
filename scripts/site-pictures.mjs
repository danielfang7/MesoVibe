// Renders the website's pictures of MesoVibe's own screens (web/img) from the real panel and
// mini-HUD, so they never drift from the app: the whole panel beside the game, its session strip,
// its Loot section, an item in its Prices tab and the mini-HUD card, each in the Light look and
// in the Dark look (the "-dark" files). They show the development stand-in's `site` session
// (ui/src/mock.ts) 46 minutes in, on a clock this script steps itself, so a rerun draws the same
// numbers. Run it before each release, and after any change to how the panel or the mini-HUD
// looks, then check the website's alt text still states the numbers in the pictures:
//
//   node scripts/site-pictures.mjs
//
// It needs Chrome; set MESOVIBE_CHROME to point at one.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { CHROME, launch, serveUi } from "./browser.mjs";

const REPO = fileURLToPath(new URL("../", import.meta.url));
const OUT = join(REPO, "web", "img");

/** The panel window's size, as the website shows it beside the game. */
const PANEL = { width: 360, height: 768 };
/** When the session starts on the stepped clock: a fixed day, so the price chart's dates stay put too. */
const START_MS = Date.UTC(2026, 10, 28, 19, 0);
/**
 * How far into the session the pictures are taken, and the seed for the stand-in's dice (each
 * kill's EXP, the mesos picked up, the hits taken): together they stop the session at the 39.39% of
 * level 41 that the website's game picture shows. Changing either, or the `site` scenario, changes
 * every number in the pictures.
 */
const SESSION_MS = 46 * 60_000 + 44_000;
const SEED = 1;
/** The item the Prices tab shows, as if the player pointed at it in game: Ilbi Throwing Stars. */
const PRICE_ITEM = 2070006;
/** WebP quality: high enough that small text keeps its edges. */
const QUALITY = 92;

/**
 * Runs in each page before its own code: a clock that stands still until the script steps it, and
 * a Math.random that rolls the same numbers every run, so the stand-in plays the same session.
 * Timers due now still run, so the page draws as usual; a timer due later waits for
 * `window.__clock.advance(ms)`, which runs every timer due in that time in order, each in a task of
 * its own, so the page and its plugin's worker see the same steps as in real time.
 */
function steppedClock(start, seed) {
  const RealDate = Date;
  const realTimeout = window.setTimeout.bind(window);
  /** Lets the page's other work run before the next timer, as between two real timers. */
  const yieldTask = () =>
    new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        port1.close();
        resolve();
      };
      port2.postMessage(null);
    });

  let now = start;
  let order = 0;
  let nextId = 1;
  const timers = new Map();
  /** The timer to run next: the earliest, and of those due together, the one set first. */
  const next = () => {
    let first = null;
    for (const entry of timers) {
      if (first === null || entry[1].at < first[1].at || (entry[1].at === first[1].at && entry[1].order < first[1].order)) first = entry;
    }
    return first;
  };
  const run = ([id, timer]) => {
    if (timer.every === null) timers.delete(id);
    else {
      timer.at += timer.every;
      timer.order = order++;
    }
    try {
      if (typeof timer.callback === "function") timer.callback(...timer.args);
    } catch (error) {
      reportError(error);
    }
  };
  let busy = false;
  /** Runs the timers already due, as a real clock would at once. */
  const wake = () => {
    if (busy) return;
    const first = next();
    if (first === null || first[1].at > now) return;
    busy = true;
    realTimeout(async () => {
      for (let due = next(); due !== null && due[1].at <= now; due = next()) {
        run(due);
        await yieldTask();
      }
      busy = false;
    }, 0);
  };
  const add = (callback, ms, args, repeat) => {
    const delay = Math.max(0, Number(ms) || 0);
    const id = nextId++;
    timers.set(id, { callback, args, at: now + delay, every: repeat ? Math.max(1, delay) : null, order: order++ });
    wake();
    return id;
  };
  window.setTimeout = (callback, ms, ...args) => add(callback, ms, args, false);
  window.setInterval = (callback, ms, ...args) => add(callback, ms, args, true);
  window.clearTimeout = window.clearInterval = (id) => timers.delete(id);

  class SteppedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(now);
      else super(...args);
    }
    static now() {
      return now;
    }
  }
  window.Date = SteppedDate;
  performance.now = () => now - start;

  // mulberry32: small, and the same sequence from the same seed everywhere.
  let state = seed >>> 0;
  Math.random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };

  window.__clock = {
    async advance(ms) {
      while (busy) await yieldTask();
      busy = true;
      const end = now + ms;
      for (let due = next(); due !== null && due[1].at <= end; due = next()) {
        now = Math.max(now, due[1].at);
        run(due);
        await yieldTask();
      }
      now = end;
      busy = false;
      wake();
      return now - start;
    },
  };
}
const CLOCK = `(${steppedClock})(${START_MS}, ${SEED});`;

/** Fails with `what` in the message, so a broken picture says which one and why. */
async function step(what, work) {
  try {
    return await work();
  } catch (error) {
    throw new Error(`${what}: ${error.message}`);
  }
}

/** Waits until the page's fonts are in and nothing on it has changed for a second. */
async function settle(page) {
  await page.until(`document.fonts.ready.then(() => document.fonts.status === "loaded")`, "the fonts");
  let last = null;
  let same = 0;
  const deadline = Date.now() + 30_000;
  while (same < 5) {
    if (Date.now() > deadline) throw new Error("the page kept changing for 30 seconds");
    const now = await page.evaluate(`document.body.innerHTML`);
    same = now === last ? same + 1 : 0;
    last = now;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** The box of the element `expression` finds, in CSS pixels; fails if there's none. */
async function box(page, expression, what) {
  const rect = await page.evaluate(`(() => {
    const element = ${expression};
    if (!element) return null;
    const { left, top, right, bottom } = element.getBoundingClientRect();
    const borderBottom = parseFloat(getComputedStyle(element).borderBottomWidth) || 0;
    return { left, top, right, bottom, borderBottom, clientWidth: element.clientWidth };
  })()`);
  if (rect === null || rect.right === rect.left || rect.bottom === rect.top) throw new Error(`no ${what} on the page`);
  return rect;
}

/**
 * A clip on whole CSS pixels. The panel lays out on fractions of a pixel, and a clip edge on a
 * fraction would catch a sliver of a divider line just past it.
 */
function clip(left, top, right, bottom) {
  const [x, y] = [Math.round(left), Math.round(top)];
  return { x, y, width: Math.round(right) - x, height: Math.round(bottom) - y };
}

/** Saves a picture to web/img and says so. */
function save(name, buffer) {
  writeFileSync(join(OUT, name), buffer);
  // WebP's VP8X header holds the canvas size, less one, in 24-bit little-endian fields.
  const size = buffer.toString("ascii", 12, 16) === "VP8X" ? `${buffer.readUIntLE(24, 3) + 1}×${buffer.readUIntLE(27, 3) + 1}` : "";
  console.log(`  web/img/${name} ${size}`.trimEnd());
}

/** The section of the Session view headed `heading`. */
const section = (heading) => `[...document.querySelectorAll(".view section.block")].find((s) => s.querySelector("h2")?.textContent === ${JSON.stringify(heading)})`;

/** The panel during the session, then its Prices tab: panel-360/720, exp-strip, loot-block and prices-tab. */
async function panelPictures(browser, origin, look) {
  const suffix = look === "dark" ? "-dark" : "";
  const url = `${origin}/?mock=site${look === "dark" ? "&look=dark" : ""}`;
  const page = await step(`the panel (${look})`, () => browser.open(url, { ...PANEL, scale: 2, reducedMotion: true, init: CLOCK }));
  try {
    // The Mac hides a scrollbar until it's used, and the panel's view scrolls.
    await page.send("Emulation.setScrollbarsHidden", { hidden: true });
    await step(`the panel (${look})`, async () => {
      // The tracker's first view means its worker runs, with its clock set: only then step time.
      await page.until(`document.querySelector(".strip") && document.querySelector(".view section.block")`, "the Session Tracker's view");
      await page.evaluate(`window.__clock.advance(${SESSION_MS})`);
      await page.until(`document.querySelector(".number-hero")?.textContent`, "the EXP/hr");
      await page.until(section("Potions"), "the Potions section");
      await settle(page);
    });

    const shoot = (clip) => page.shot({ clip, format: "webp", quality: QUALITY });
    await step(`panel-720${suffix}.webp`, async () => save(`panel-720${suffix}.webp`, await shoot({ x: 0, y: 0, ...PANEL })));
    // The strip, the Loot section and the Prices tab are shown on the website at up to about 440px
    // wide, larger than in the app, so they're saved at three times their size to stay sharp there.
    await page.send("Emulation.setDeviceMetricsOverride", { ...PANEL, deviceScaleFactor: 3, mobile: false });
    await settle(page);
    await step(`exp-strip${suffix}.webp`, async () => {
      // The strip without the line under it, which sets it apart from the view below.
      const strip = await box(page, `document.querySelector(".strip")`, "session strip");
      const bottom = Math.floor(strip.bottom - strip.borderBottom - 0.5);
      save(`exp-strip${suffix}.webp`, await shoot(clip(strip.left, strip.top, strip.left + strip.clientWidth, bottom)));
    });
    await step(`loot-block${suffix}.webp`, async () => {
      // The section with the view's side margins, and 14px over and under it: clear of the lines
      // over this section and the next, which sit 16px out.
      const view = await box(page, `document.querySelector(".view")`, "Session view");
      const heading = await box(page, `${section("Loot")}?.querySelector("h2")`, "Loot heading");
      const loot = await box(page, section("Loot"), "Loot section");
      save(`loot-block${suffix}.webp`, await shoot(clip(view.left, heading.top - 14, view.left + view.clientWidth, loot.bottom + 14)));
    });
    await step(`panel-360${suffix}.webp`, async () => {
      await page.send("Emulation.setDeviceMetricsOverride", { ...PANEL, deviceScaleFactor: 1, mobile: false });
      await settle(page);
      save(`panel-360${suffix}.webp`, await shoot({ x: 0, y: 0, ...PANEL }));
      await page.send("Emulation.setDeviceMetricsOverride", { ...PANEL, deviceScaleFactor: 3, mobile: false });
    });

    await step(`prices-tab${suffix}.webp`, async () => {
      await page.evaluate(`document.querySelector('[aria-label="Prices"]').click()`);
      await page.until(`typeof window.__mockPoint === "function" && document.querySelector('[data-key="price-search"]')`, "the Prices tab");
      // As if the player pointed at the item in game.
      await page.evaluate(`window.__mockPoint([${PRICE_ITEM}])`);
      await page.until(`document.querySelector('[data-key="price-title"]')?.textContent && document.querySelector('[data-key="price-chart"]')`, "the item's price and chart");
      await settle(page);
      // From the top of the tab, under the strip's line, through the chart, stopping short of the
      // week's range and the other figures under it.
      const view = await box(page, `document.querySelector(".view")`, "Prices tab");
      const next = await box(page, `document.querySelector('[data-key="price-chart"]')?.nextElementSibling`, "row under the price chart");
      save(`prices-tab${suffix}.webp`, await shoot(clip(view.left, view.top + 2, view.left + view.clientWidth, next.top - 1)));
    });
    if (page.errors.length > 0) throw new Error(`the panel (${look}) threw: ${page.errors.join("; ")}`);
  } finally {
    page.close();
  }
}

/**
 * The mini-HUD card over nothing, in both looks, with the summary the panel's session just shared:
 * hud-card and hud-card-dark, cut to the same size so the website can show either in one place.
 */
async function hudPictures(browser, origin) {
  // The card's window, as the app sizes it over the game (app/src/dock.rs).
  const dock = readFileSync(join(REPO, "app", "src", "dock.rs"), "utf8");
  const [width, height] = ["HUD_WIDTH", "HUD_HEIGHT"].map((key) => Number(new RegExp(`const ${key}: f64 = ([\\d.]+);`).exec(dock)?.[1]));
  if (!width || !height) throw new Error("hud-card.webp: couldn't find the mini-HUD's size in app/src/dock.rs");
  const cards = [];
  try {
    for (const look of ["light", "dark"]) {
      const name = `hud-card${look === "dark" ? "-dark" : ""}.webp`;
      const url = `${origin}/hud.html?mock=site${look === "dark" ? "&look=dark" : ""}`;
      const page = await step(name, () => browser.open(url, { width, height, scale: 2, transparent: true, reducedMotion: true, init: CLOCK }));
      cards.push({ name, page });
      await step(name, async () => {
        await page.until(`document.documentElement.getAttribute("data-look") === ${JSON.stringify(look)} && document.querySelector(".hud-figure:not(.none)")`, "the card's figures");
        // One status from the stand-in, as the card has from the engine in the app.
        await page.evaluate(`window.__clock.advance(1000)`);
        await settle(page);
        if ((await page.evaluate(`document.querySelectorAll(".hud-figure.none, .hud-hint").length`)) > 0) {
          throw new Error("a figure is missing: the panel's session didn't reach the card");
        }
        cards.at(-1).bottom = (await box(page, `document.querySelector(".hud-edge")`, "card")).bottom;
      });
    }
    // The window's 8px of room round the card, and 16px under the taller one, where the Dark
    // look's soft shadow fades out.
    const area = clip(0, 0, width, Math.min(height, Math.max(...cards.map((card) => card.bottom)) + 16));
    for (const { name, page } of cards) {
      await step(name, async () => save(name, await page.shot({ clip: area, format: "webp", quality: QUALITY })));
      if (page.errors.length > 0) throw new Error(`${name}: the card threw: ${page.errors.join("; ")}`);
    }
  } finally {
    for (const { page } of cards) page.close();
  }
}

async function main() {
  if (CHROME === null) throw new Error("no Chrome found. Install Google Chrome, or set MESOVIBE_CHROME to a Chrome or Chromium program.");
  const ui = await serveUi();
  let browser = null;
  try {
    browser = await launch();
    // A first start of the dev server may reload a page once it has prepared the panel's packages:
    // open each page once, so no picture is taken across a reload.
    for (const page of ["", "hud.html"]) {
      const warm = await step("the first start of the ui dev server", () => browser.open(`${ui.origin}/${page}?mock=site`));
      await step("the first start of the ui dev server", () => warm.until(`document.querySelector(".strip, .hud")`, page || "the panel"));
      warm.close();
    }
    for (const look of ["light", "dark"]) await panelPictures(browser, ui.origin, look);
    await hudPictures(browser, ui.origin);
  } finally {
    ui.close();
    await browser?.close();
  }
}

console.log("Rendering the website's pictures of MesoVibe:");
main().catch((error) => {
  console.error(`site-pictures: ${error.message}`);
  process.exitCode = 1;
});
