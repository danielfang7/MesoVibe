// The browser version's pop-out: the mini-HUD card in the browser's picture-in-picture window, and
// along its bottom the price of the item the player points at.
import assert from "node:assert/strict";
import { test } from "node:test";

import { LABEL_STAYS_MS, labelStays } from "../ui/src/web/label-stays.ts";
import { CHROME, launch, serveUi } from "./browser.mjs";

const stars = { name: "Ilbi Throwing Stars", usual: 21_000_000, change: 0.08, npc: null, world: "Windia", oldSinceMs: null, untradable: false, stats: "plain", learning: null };

// Fails if the price blinks off as the player goes from one item to the next, stays for good, or
// an earlier item's price comes back.
test("a price stays a moment after the player stops pointing", () => {
  const shown = labelStays();
  const gloves = { ...stars, name: "Work Gloves" };
  assert.equal(shown(null, 0), null);
  assert.equal(shown(stars, 10_000), stars);
  assert.equal(shown(null, 10_250), stars, "still there for the eyes to reach");
  assert.equal(shown(gloves, 10_500), gloves, "the next item at once");
  assert.equal(shown(null, 10_500 + LABEL_STAYS_MS - 1), gloves);
  assert.equal(shown(null, 10_500 + LABEL_STAYS_MS), null);
  assert.equal(shown(null, 20_000), null);
});

test("the pop-out shows the price of the item pointed at", { skip: CHROME ? false : "no Chrome found (set MESOVIBE_CHROME)", timeout: 90_000 }, async (t) => {
  const ui = await serveUi();
  t.after(() => ui.close());
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.open(`${ui.origin}/?mock=grind`);
  await page.until(`document.querySelector(".strip")`, "the panel's page");

  // The browser opens the window only from a press, which this evaluation counts as.
  await page.evaluate(`import("/src/web/pip.ts").then(({ PopOut }) => { window.popOut = new PopOut(documentPictureInPicture); })`);
  const opened = await page.send("Runtime.evaluate", { expression: `popOut.open()`, awaitPromise: true, userGesture: true });
  assert.equal(opened.exceptionDetails, undefined, "the window opens");

  const status = (atMs) => ({ reading: true, state: "capturing", fullScreen: false, exp: { level: 42, exp: 1, expShown: true, pctHundredths: 6462, needed: 2, confirmed: true }, unreadable: null, askLevel: null, stale: false, atMs });
  const grind = { expPerHour: 48_210, recentExpPerHour: 43_412, expGained: 96_420, level: 42, pctHundredths: 6462, minutesToLevel: 174.5, lootPerHour: 21_480, potCostPerHour: 3_000 };
  const tick = (label, atMs) => page.evaluate(`(popOut.heardStatus(${JSON.stringify(status(atMs))}), popOut.heardLabel(${JSON.stringify(label)}, ${atMs}))`);
  const summary = (over = {}) => page.evaluate(`popOut.heardSummary(${JSON.stringify({ ...grind, ...over })})`);
  const inWindow = (expression) => page.evaluate(`((document, window) => ${expression})(documentPictureInPicture.window.document, documentPictureInPicture.window)`);
  const words = (key) => inWindow(`document.querySelector('[data-key="${key}"]')?.textContent ?? null`);
  const quietRow = () => inWindow(`[...document.querySelectorAll(".hud-box.quiet")].map((box) => window.getComputedStyle(box).visibility)`);

  // Fails if the window leaves out the item's name, who the price is from, or its styles.
  await t.test("with its name, this week's move and where it's from", async () => {
    await summary();
    await tick(null, 1_000);
    assert.equal(await words("label-price"), null, "no price while pointing at nothing");
    await tick(stars, 1_250);
    assert.equal(await words("label-name"), "Ilbi Throwing Stars");
    assert.equal(await words("label-price"), "21M");
    assert.equal(await words("label-move"), "▲ 8% week");
    assert.equal(await words("label-credit"), "Windia · Cozy Markets");
    assert.equal(await inWindow(`window.getComputedStyle(document.querySelector(".pop-price")).backgroundColor`), "rgb(47, 50, 96)");
    assert.equal(await inWindow(`document.querySelector(".hud").contains(document.querySelector(".pop-price"))`), false, "outside the card's live region");
  });

  // The window opens at a size that holds the card with a price under it. Fails if the price covers
  // a figure, or a long name widens the window's contents.
  await t.test("under the card, not over its figures", async () => {
    await tick({ ...stars, name: "[Mastery Book] A Very Long Item Name That Runs On and On" }, 1_500);
    const { figures, price, width, inner } = await inWindow(`(() => {
      const box = (selector) => document.querySelector(selector).getBoundingClientRect();
      return { figures: box(".hud-grid").bottom, price: box(".pop-price").top, width: document.documentElement.scrollWidth, inner: window.innerWidth };
    })()`);
    assert.ok(figures <= price, `the figures end at ${figures}, the price starts at ${price}`);
    assert.ok(width <= inner, `${width}px of contents in ${inner}px`);
    assert.deepEqual(await quietRow(), ["visible", "visible", "visible"]);
  });

  // A card with a tip and the potion hint has no room under it. Fails if the price cuts through a
  // row of figures, covers the main ones, or the row doesn't come back.
  await t.test("in place of the last row when the card is at its tallest", async () => {
    await summary({ askForMesos: true, potsUncounted: true, potCostPerHour: null });
    await tick(stars, 2_000);
    assert.deepEqual(await quietRow(), ["hidden", "hidden", "hidden"]);
    const main = await inWindow(`Math.max(...[...document.querySelectorAll(".hud-box.hero")].map((box) => box.getBoundingClientRect().bottom)) <= document.querySelector(".pop-price").getBoundingClientRect().top`);
    assert.equal(main, true, "the main figures stay in view");
    await tick(null, 2_000 + LABEL_STAYS_MS);
    assert.equal(await words("label-price"), null, "gone with the tooltip");
    assert.deepEqual(await quietRow(), ["visible", "visible", "visible"]);
  });

  // Fails if the learning card's words are missing where the app's label has them.
  await t.test("or that the name is still being learned", async () => {
    await tick({ learning: { pick: true } }, 10_000);
    assert.equal(await words("label-learning"), "Learning this name");
    assert.equal(await words("label-name"), null);
  });

  assert.deepEqual(page.errors, []);
});
