// A smoke test of the panel (ui/src) in headless Chrome, against the development stand-in for the
// host (ui/src/mock.ts): a new install reading straight away, the live session strip, End and
// Reset with Undo, Safe mode's way back, the blocked state, the display and startup settings and
// the mini-HUD, and the website's links to its questions. It drives Chrome through browser.mjs,
// over the DevTools protocol with Node's own WebSocket, so it needs no browser package. It's
// skipped when no Chrome is installed; set MESOVIBE_CHROME to point at one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CHROME, launch, serveUi } from "./browser.mjs";
import { clockScript } from "./stepped-clock.mjs";

const REPO = fileURLToPath(new URL("../", import.meta.url));
/** A clock that stands still until a test steps it, from a fixed day, with the same dice every run. */
const CLOCK = clockScript(Date.UTC(2026, 10, 28, 19, 0), 1);
/** Counts from now each time the open view is drawn again, in `window.__redraws`. */
const redrawsCounted = `(() => {
  window.__redraws = 0;
  new MutationObserver(() => window.__redraws++).observe(document.querySelector(".view"), { childList: true });
  return true;
})()`;

/**
 * The strip once its session's buttons are in. It changes height as a session starts, which moves the
 * view under it, so a press aimed before then can land beside its button.
 */
const stripSettled = `[...document.querySelectorAll(".strip button")].some((b) => b.textContent === "End" && b.offsetParent !== null)`;

test("the panel", { skip: CHROME ? false : "no Chrome found (set MESOVIBE_CHROME)", timeout: 180_000 }, async (t) => {
  // The panel loads the Session Tracker's bundle from /plugins; the dev server builds it from source.
  const ui = await serveUi();
  t.after(() => ui.close());
  const browser = await launch();
  t.after(() => browser.close());
  const at = (scenario, page = "") => `${ui.origin}/${page}?mock=${scenario}`;

  const checked = (key) => `document.querySelector('[data-key="${key}"]')?.getAttribute("aria-checked")`;
  const disabled = (key) => `document.querySelector('[data-key="${key}"]')?.disabled`;
  const textOf = (key) => `document.querySelector('[data-key="${key}"]')?.textContent`;
  const openSettings = async (page) => {
    await page.until(`document.querySelector(".strip")`, "the panel");
    await page.evaluate(`document.querySelector('[aria-label="Settings"]').click()`);
  };

  // Minutes of play on a stepped clock (scripts/stepped-clock.mjs), run in a moment: the stand-in's
  // timers wait for `window.__clock.advance(ms)`, and its dice roll the same every run.
  const stepped = (scenario) => browser.open(at(scenario), { init: CLOCK });
  const advance = (page, ms) => page.evaluate(`window.__clock.advance(${ms})`);
  /** Five seconds in: the game is read, and the Session Tracker has said the level it read. */
  const trackerReads = async (page) => {
    await page.until(`document.querySelector(".strip")`, "the panel");
    await advance(page, 5_000);
    await page.until(`document.querySelector(".overview")?.hidden === false`, "the Session Tracker's first summary");
  };

  // A new install goes straight to the panel and reads the game: no first-run screen, and no
  // Safe mode offer while it looks for the game. "Open with MapleStory Classic" starts on. Fails
  // if a first-run choice comes back, Safe mode is offered outside Settings, or the switch starts
  // off.
  await t.test("a new install reads the game straight away, with Open with MapleStory Classic on", async () => {
    const page = await browser.open(at("first"));
    const status = `document.querySelector(".status-text")?.textContent`;
    await page.until(`${status} === "Looking for the game…"`, "looking for the game");
    const buttons = `[...document.querySelectorAll("button")].map((b) => b.textContent.trim())`;
    assert.ok(!(await page.evaluate(buttons)).includes("Use Safe mode"), "no Safe mode offer while looking");
    await page.until(`/^(Ready|Live)$/.test(${status})`, "reading");
    assert.doesNotMatch(await page.evaluate("document.body.innerText"), /Before you start/);
    await openSettings(page);
    assert.equal(await page.until(checked("settings-startup"), "the startup switch"), "true", "on from the first start");
    assert.match(
      await page.evaluate(textOf("settings-startup-note")),
      /^MesoVibe waits in the Dock and opens with the game\. Off, closing the panel quits it\.$/,
    );
    // Credits names the game data, including what Meat and Lemon restore.
    await page.evaluate(`document.querySelector('[data-key="fold-Credits"]').click()`);
    assert.match(await page.until(`document.querySelector('[data-key="fold-Credits"]').parentElement.open && document.body.innerText`, "Credits open"), /OSMS Data Explorer.+what Meat and Lemon restore\./);
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // A reading no EXP gain has confirmed yet says what confirms it. Fails if the panel says it's
  // ready while the session can't count the reading yet.
  await t.test("an unconfirmed first reading shows with what confirms it", async () => {
    const page = await browser.open(at("checking"));
    await page.until(`document.querySelector(".status-text")?.textContent === "Checking…"`, "checking");
    assert.equal(await page.evaluate(`document.querySelector(".start-title").textContent`), "Get a few kills");
    assert.equal(await page.evaluate(`document.querySelector(".start .help").textContent`), "MesoVibe is checking your EXP bar. First time only.");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // A bar showing only its percent, with the level tiles unknown, asks for the level:
  // text that isn't a level is caught in the panel, a level the tiles can't show comes back
  // refused, and the right one closes the question. Fails if the question is missing, typing is
  // lost to the statuses arriving, or an answer isn't sent.
  await t.test("a level the bar doesn't show is asked for before the session", async () => {
    const page = await browser.open(at("level"));
    const status = `document.querySelector(".status-text")?.textContent`;
    await page.until(`${status} === "Enter your level"`, "the question");
    assert.equal(await page.evaluate(`document.querySelector(".start-title").textContent`), "What's your level?");
    await page.until(`document.querySelector('[data-key="level-input"]')`, "the level field");
    assert.equal(await page.evaluate(`document.querySelector('label[for="level-input"]')?.textContent`), "Your level");
    const save = (typed) => `(() => {
      const input = document.querySelector('[data-key="level-input"]');
      input.value = ${JSON.stringify(typed)};
      document.querySelector('[data-key="level-ask"]').requestSubmit();
    })()`;
    await page.evaluate(save("seventy"));
    assert.equal(await page.evaluate(textOf("level-error")), "Enter a number, like 71.");
    assert.equal(await page.evaluate(`window.__mockLevels`), undefined, "nothing sent");
    await page.evaluate(save("17"));
    await page.until(`${textOf("level-error")} === "That doesn't match your status bar."`, "refused");
    // Statuses keep arriving: the field and what's typed in it stay.
    await page.evaluate(`document.querySelector('[data-key="level-input"]').value = "7"`);
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(await page.evaluate(`document.querySelector('[data-key="level-input"]').value`), "7");
    await page.evaluate(save("71"));
    await page.until(`document.querySelector('[data-key="level-ask"]') === null && ${status} !== "Enter your level"`, "the question closed");
    assert.deepEqual(await page.evaluate(`window.__mockLevels`), [17, 71]);
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // About also says how the last check went. Fails if the update line is missing, the click isn't
  // sent, a failure is hidden, or Check now does nothing.
  await t.test("a ready update is offered in the strip and installs only when clicked", async () => {
    const page = await browser.open(at("update"));
    const line = `document.querySelector('[data-key="strip-update"]')?.textContent`;
    assert.equal(await page.until(line, "the update line"), "Version 0.2.0 is readyRestart");
    assert.equal(await page.evaluate("window.__mockInstalls.count"), 0, "nothing installs on its own");
    await page.evaluate(`document.querySelector('[data-key="strip-update-restart"]').click()`);
    await page.until(`${line} === "Restarting into 0.2.0…"`, "restarting");
    assert.equal(await page.evaluate("window.__mockInstalls.count"), 1);
    assert.deepEqual(page.errors, []);
    page.close();

    const failed = await browser.open(at("updatefail"));
    await openSettings(failed);
    const status = textOf("settings-update-status");
    assert.match(await failed.until(status, "About's update line"), /^Update check failed\. MesoVibe couldn't reach GitHub/);
    assert.equal(await failed.evaluate(line), "", "a failed check stays out of the strip");
    await failed.evaluate(`document.querySelector('[data-key="settings-update-check"]').click()`);
    await failed.until(`${status} === "Up to date"`, "up to date after Check now");
    assert.deepEqual(failed.errors, []);
    failed.close();
  });

  // The Session view shows the map as a picture of its name, and under the EXP the mesos read from
  // the inventory, adding up on screen. Fails if the picture never arrives or is drawn without its
  // mask, a row is signed wrong, or the net leaves out a row over it.
  await t.test("the Session view shows the map's name picture, and the mesos read from the inventory", async () => {
    const page = await browser.open(at("loot"));
    const picture = `document.querySelector('.map-name .game-text[aria-label^="The map you"]')`;
    await page.until(`${picture}?.style.maskImage?.startsWith('url("data:image/png')`, "the map's picture");
    assert.ok(await page.evaluate(`${picture}.getBoundingClientRect().width > 0`), "drawn with a size");
    const book = (label) => `[...document.querySelectorAll(".book-rows > div")].find((d) => d.querySelector("dt").textContent === ${JSON.stringify(label)})?.querySelector("dd").textContent`;
    await page.until(`/^\\+[\\d,]+$/.test(${book("Picked up")} ?? "")`, "the mesos picked up, signed");
    // What isn't known yet has no row, rather than a dash. Fails if one comes back.
    assert.equal(await page.evaluate(book("Sold")), undefined, "nothing sold yet");
    // One read, so a meso total arriving between rows can't split the sum.
    const books = await page.evaluate(`[...document.querySelectorAll(".book-rows > div")].map((d) => [d.querySelector("dt").firstChild.textContent, d.querySelector("dd").textContent])`);
    const amount = (text) => (text.startsWith("−") ? -1 : 1) * Number(text.replace(/\D/g, ""));
    const [netLabel, netText] = books.at(-1);
    const rows = books.slice(0, -1);
    assert.equal(rows[0][0], "Picked up", "what was picked up comes first");
    assert.equal(amount(netText), rows.reduce((total, [, text]) => total + amount(text), 0), `${netLabel} ${netText} adds up ${JSON.stringify(rows)}`);
    // The net says when it leaves the potions out: exactly while their cost isn't known.
    assert.equal(netLabel, rows.some(([label]) => label === "Potions") ? "Net mesos" : "Net before potions");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // History lists past sessions side by side, then All time. A row opens for the rest of it, and a
  // session saved by an older build keeps its pickup estimate, marked "≈" and read aloud as
  // "about". Fails if a row doesn't open, closes on the next redraw, loses the estimate's mark, or
  // All time stands still while History is open.
  await t.test("History compares past sessions, opens one for the rest, and keeps All time up to date", async () => {
    const page = await browser.open(at("loot"));
    await page.until(`document.querySelector('.rail [aria-label="History"]')`, "the rail");
    await page.evaluate(`document.querySelector('.rail [aria-label="History"]').click()`);
    const opener = `document.querySelector(".view .row-open")`;
    await page.until(opener, "the older session's row");
    assert.deepEqual(await page.evaluate(`[...document.querySelector(".view .table thead tr").cells].map((c) => c.textContent)`), ["Map", "EXP/hr", "Mesos/hr"]);
    const estimate = `document.querySelector(".view .table tbody td:nth-child(3)")`;
    assert.match(await page.evaluate(`${estimate}.textContent`), /^≈about [\d.]+K$/);
    assert.equal(await page.evaluate(`${estimate}.querySelector(".visually-hidden")?.textContent`), "about ", "screen readers hear the estimate as about");

    const more = `document.querySelector(".view .row-more")`;
    assert.deepEqual(await page.evaluate(`[${opener}.getAttribute("aria-expanded"), ${more}.checkVisibility()]`), ["false", false], "closed to start");
    await page.evaluate(`${opener}.focus(); ${opener}.click()`);
    assert.deepEqual(await page.evaluate(`[${opener}.getAttribute("aria-expanded"), ${more}.checkVisibility()]`), ["true", true]);
    assert.match(await page.evaluate(`${more}.textContent`), /Loot, estimated≈about [\d.]+K/);
    const row = (label) => `[...document.querySelectorAll(".view .block dt")].find((d) => d.textContent === ${JSON.stringify(label)})?.nextElementSibling?.textContent`;
    const before = await page.until(row("Picked up"), "All time's mesos picked up");
    await page.until(`((m) => m !== undefined && m !== ${JSON.stringify(before)})(${row("Picked up")})`, "All time's mesos rising with History open");
    assert.equal(await page.evaluate(`${opener}.getAttribute("aria-expanded")`), "true", "still open after a redraw");
    assert.equal(await page.evaluate(`document.activeElement === ${opener}`), true, "the keyboard keeps its place");
    await page.evaluate(`${opener}.click()`);
    assert.equal(await page.evaluate(`${more}.checkVisibility()`), false, "closed again");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // What MesoVibe sees lists each thing read with its latest value, says what's never read, and
  // keeps how often and when behind Every detail. Fails if a row or its value is missing, a reader
  // isn't described, or the details don't stay open while the readings repaint the view.
  await t.test("What MesoVibe sees lists each reading, with the details one press away", async () => {
    const page = await browser.open(at("loot"));
    await page.until(`document.querySelector('.rail [aria-label="What MesoVibe sees"]')`, "the rail");
    await page.evaluate(`document.querySelector('.rail [aria-label="What MesoVibe sees"]').click()`);
    assert.match(await page.until(`/\\d/.test(${textOf("sees-hp-mp")}) && ${textOf("sees-hp-mp")}`, "the HP and MP row"), /^HP and MP\d+\/1386 · \d+\/1140$/);
    assert.match(await page.evaluate(textOf("sees-exp")), /^EXP bar✓ Lv 42 · [\d,]+ · \d+\.\d\d%$/);
    assert.equal(await page.evaluate(textOf("sees-mesos")), "MesosWhen your inventory is open");
    assert.equal(await page.evaluate(textOf("sees-slots")), "Quick slotsReading");
    assert.equal(await page.evaluate(textOf("sees-chat")), "ChatWhispers, party, friends");
    await page.until(`document.querySelector('[data-key="sees-map"] .game-text')?.style.maskImage`, "the map row's picture");
    assert.equal(await page.evaluate(`document.querySelector(".never").textContent`), "Never your keyboard, mouse, or the game's memory, files or network.");
    assert.doesNotMatch(await page.evaluate(`document.querySelector(".view").textContent`), /pickup notices/);

    const summary = `document.querySelector('[data-key="fold-Every detail"]')`;
    assert.equal(await page.evaluate(`${summary}.parentElement.open`), false, "closed to start");
    await page.evaluate(`${summary}.focus(); ${summary}.click()`);
    await page.until(`${summary}.parentElement.open`, "Every detail open");
    // Readings repaint this view four times a second.
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.deepEqual(await page.evaluate(`[${summary}.parentElement.open, document.activeElement === ${summary}]`), [true, true], "open, with the keyboard still on it");
    const details = await page.evaluate(`${summary}.parentElement.innerText`);
    for (const said of [/EXP bar, HP, MP and quick slots: up to 4 times a second/, /Only the mesos you carry, never the amount stored/, /to count the potions you drink/, /Map name: after a map change/, /Item names: the item you point at/, /Chat: whisper, party and friend lines, as pictures/]) assert.match(details, said);
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // Saved sessions that can't be opened must not read as empty: the tracker stays off with the
  // reason and Restart, and saves nothing over them. Fails if it starts with nothing (its first
  // save would replace the history) or if Restart doesn't read again.
  await t.test("saved sessions that can't be read keep the tracker off until Restart reads them", async () => {
    const page = await browser.open(at("unreadable"));
    const alert = `document.querySelector(".view .state.error")?.textContent`;
    assert.equal(
      await page.until(alert, "the read error"),
      "Couldn't read Session Tracker's saved data (Access is denied. (os error 5)). It's kept as it is, and Session Tracker stays off so nothing is saved over it. Restart to try again.",
    );
    assert.equal(await page.evaluate("window.__mockStorage.saves"), 0, "nothing saved over it");
    await page.evaluate(`document.querySelector('[data-key="restart"]').click()`);
    await page.until(`!document.querySelector(".view .state.error") && window.__mockStorage.reads === 2`, "the tracker after Restart");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // History belongs to the same tracker, so when it has stopped the tab shows the same reason and
  // Restart. Fails if History is blank or stale instead, or its Restart doesn't bring it back.
  await t.test("History shows the stopped tracker's reason and Restart too", async () => {
    const page = await browser.open(at("unreadable"));
    const alert = `document.querySelector(".view .state.error")?.textContent`;
    const reason = await page.until(alert, "the read error");
    // Marks the Session view's copy, so the one checked below is History's own.
    await page.evaluate(`document.querySelector(".view .state.error").dataset.session = "yes"`);
    await page.evaluate(`document.querySelector('[aria-label="History"]').click()`);
    assert.equal(await page.evaluate(`document.querySelector('[aria-label="History"]').getAttribute("aria-current")`), "page");
    assert.equal(await page.until(alert, "the read error in History"), reason);
    assert.equal(await page.evaluate(`document.querySelector(".view .state.error").dataset.session`), undefined, "drawn by History");
    assert.equal(await page.evaluate(`document.querySelector('.view [data-key="restart"]')?.textContent`), "Restart");
    assert.equal(await page.evaluate("window.__mockStorage.saves"), 0, "nothing saved over it");
    await page.evaluate(`document.querySelector('.view [data-key="restart"]').click()`);
    await page.until(`!document.querySelector(".view .state.error") && document.querySelector(".view .state.empty")?.textContent === "Ended sessions show up here." && window.__mockStorage.reads === 2`, "History after Restart");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // A login item registered from the disk image would stop working, so the switch stays off and
  // says what to do instead. Fails if the switch is on or usable, or the reason is hidden.
  await t.test("run from the disk image, Open with MapleStory Classic says to move MesoVibe first", async () => {
    const page = await browser.open(at("moved"));
    await openSettings(page);
    assert.equal(await page.until(checked("settings-startup"), "the startup switch"), "false");
    await page.until(`${disabled("settings-startup")} === true`, "the startup switch, disabled");
    // Why it can't be turned on is something to act on, so it stays in view rather than in a hint.
    const problem = `document.querySelector('[data-key="settings-startup-problem"]')`;
    assert.match(await page.evaluate(`${problem}.textContent`), /Move MesoVibe to your Applications folder/);
    assert.equal(await page.evaluate(`${problem}.checkVisibility()`), true, "in view");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // Fails if the OS's error is swallowed or the switch flips anyway.
  await t.test("Settings switches the opt-in, and says why when the OS refuses", async () => {
    const page = await browser.open(at("grind"));
    await openSettings(page);
    assert.equal(await page.until(checked("settings-startup"), "the startup switch"), "true", "on from the first start");
    await page.evaluate(`document.querySelector('[data-key="settings-startup"]').click()`);
    await page.until(`${checked("settings-startup")} === "false"`, "switched off");
    page.close();

    const refused = await browser.open(at("loginfail"));
    await openSettings(refused);
    await refused.until(`${checked("settings-startup")} === "false"`, "the startup switch");
    await refused.evaluate(`document.querySelector('[data-key="settings-startup"]').click()`);
    const error = await refused.until(textOf("settings-startup-error"), "the error");
    assert.match(error, /^Open with MapleStory Classic didn't change\. .+Access is denied\.$/);
    assert.equal(await refused.evaluate(checked("settings-startup")), "false");
    assert.deepEqual(refused.errors, []);
    refused.close();
  });

  // The strip and the Session view as the player sees them. Fails if host and plugin action names
  // drift, the three buttons stop matching, the recent and overall rates swap or lose their
  // lowercase k, focus is lost, or a figure shows twice.
  await t.test("Pause, Reset and End sit in one row, the Session view leads with the recent rate, and End and Reset can be undone", async () => {
    const page = await browser.open(at("grind"));
    const actions = `document.querySelector(".strip-actions")`;
    await page.until(`${actions}`, "the strip");
    assert.equal(await page.evaluate(`${actions}.hidden`), true, "nothing to end before the first gain");
    await page.until(`/^(Ready|Live)$/.test(document.querySelector(".status-text")?.textContent)`, "reading");
    const rate = await page.until(`!document.querySelector(".pace .hero").hidden && document.querySelector(".pace .number-hero").textContent`, "the recent EXP/hr");
    assert.match(rate, /^\d+(\.\d+)?k$/, "EXP/hr with a lowercase k");
    // The k is the digits' own size, weight and color: one text node, no smaller suffix.
    assert.equal(await page.evaluate(`document.querySelector(".pace .number-hero").childElementCount`), 0);
    assert.match(await page.evaluate(`document.querySelector(".pace .number-hero").title`), /EXP per hour over the last 5 minutes$/);
    assert.match(await page.until(`!document.querySelector(".overall").hidden && document.querySelector(".overall > div:not([hidden]) dd").textContent`, "the whole session's rate"), /^\d+(\.\d+)?k\/hr$/);
    assert.match(await page.evaluate(`document.querySelector(".eta-row").textContent`), /^(<1 min|\d+ min|\d+h( \d+m)?) to Lv 43$/);
    await page.until(`!${actions}.hidden && document.querySelector(".status-text").textContent === "Live"`, "the buttons after the first gain");
    assert.match(await page.evaluate(`document.querySelector(".play-time").textContent`), /^\d+s$/, "the time played beside the status");
    const buttons = await page.evaluate(`[...${actions}.querySelectorAll("button")].map((b) => {
      const r = b.getBoundingClientRect();
      const style = getComputedStyle(b);
      return { key: b.dataset.key, text: b.textContent, icons: b.querySelectorAll("svg").length, width: Math.round(r.width), top: Math.round(r.top), look: [style.borderTopColor, style.backgroundColor, style.color, style.fontWeight].join() };
    })`);
    assert.deepEqual(buttons.map((b) => b.key), ["strip-pause", "strip-reset", "strip-end"], "Pause, then Reset, then End");
    assert.deepEqual(buttons.map((b) => b.text), ["Pause", "Reset", "End"], "each says what it does");
    assert.ok(buttons.every((b) => b.icons === 1), "each with its icon");
    assert.equal(new Set(buttons.map((b) => b.width)).size, 1, "the same width");
    assert.equal(new Set(buttons.map((b) => b.top)).size, 1, "one row");
    assert.equal(new Set(buttons.map((b) => b.look)).size, 1, "the same look");
    // Each figure and its name once, and one level bar. Fails if the tracker's notes repeat one.
    const said = await page.evaluate(`document.querySelector(".session").innerText`);
    for (const once of [/EXP gained/g, /Whole session/g, /last 5 min/gi, /to go/g]) assert.equal(said.match(once)?.length, 1, `${once} once`);
    assert.equal(await page.evaluate(`document.querySelectorAll('.session [role="progressbar"]').length`), 1);
    assert.equal(await page.evaluate(`document.querySelectorAll("[role=switch]").length`), 0, "no Safe mode switch in the strip");

    const focusedKey = `document.activeElement?.dataset?.key`;
    await page.evaluate(`document.querySelector('[data-key="strip-reset"]').click()`);
    await page.until(`document.querySelector(".notice")?.textContent.includes("Session reset.")`, "the reset notice");
    assert.equal(await page.until(focusedKey, "focus on Undo"), "notice-undo");
    assert.ok(await page.click("Undo"));
    await page.until(`document.querySelector(".notice")?.textContent.includes("Session restored.")`, "the undo");
    assert.ok(await page.evaluate(`document.activeElement === document.querySelector(".strip")`), "focus back on the strip");

    await page.until(`!${actions}.hidden`, "Reset and End again");
    await page.evaluate(`document.querySelector('[data-key="strip-end"]').click()`);
    const saved = await page.until(`document.querySelector(".notice")?.textContent.match(/Saved: [\\d,]+ EXP in \\d+s/)?.[0]`, "the recap");
    assert.match(saved, /^Saved: [\d,]+ EXP in /);
    assert.equal(await page.until(focusedKey, "focus on Undo"), "notice-undo");
    // Statuses repaint the strip four times a second; the focused Undo must stay the same element
    // through them, and an Enter held down on End must not repeat onto it.
    await page.evaluate(`(() => {
      window.__undo = document.querySelector('[data-key="notice-undo"]');
      window.__paints = 0;
      new MutationObserver(() => window.__paints++).observe(document.querySelector(".status-text"), { childList: true, characterData: true, subtree: true });
    })()`);
    // Each status sets the status line again, even when its words don't change.
    await page.until(`window.__paints >= 2`, "two status repaints");
    assert.ok(await page.evaluate(`document.querySelector('[data-key="notice-undo"]') === window.__undo`), "Undo kept across repaints");
    const press = (repeat) => `window.__undo.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat: ${repeat}, cancelable: true }))`;
    assert.equal(await page.evaluate(press(true)), false, "a held Enter is ignored");
    assert.equal(await page.evaluate(press(false)), true, "a fresh Enter is left alone");
    // The next session's first gain arrives within seconds; until a rate means anything the view
    // says it's coming.
    await page.until(`document.querySelector(".hero-empty")?.textContent === "Measuring your EXP/hr…"`, "the rate on its way");
    // The ended session is in History: the day and the time played under its map.
    const show = (name) => page.evaluate(`document.querySelector('.rail [aria-label="${name}"]').click()`);
    await show("History");
    assert.match(await page.until(`document.querySelector(".view .cell-detail")?.textContent`, "the session's row"), /^[A-Z][a-z]{2}\u00a0\d{1,2} · \d+s$/);
    await show("Session");
    assert.ok(await page.click("Undo"));
    await page.until(`document.querySelector(".notice")?.textContent.includes("Session restored.")`, "the undo of End");
    await show("History");
    await page.until(`document.querySelector(".view .state.empty") && document.querySelector(".view .cell-detail") === null`, "the history row taken back");
    await show("Session");
    assert.ok(await page.evaluate(`document.querySelector(".number-hero").textContent.length > 0`));
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // Before the first gain the view has one headline, the level, its bar and the EXP to go: no rate,
  // no mesos and no list of zeros. The game sends no EXP change here, so this fails if the tracker
  // only learns the bar from a change it may have missed.
  await t.test("before the first gain the Session view says what starts it, with the level and the EXP to go", async () => {
    const page = await browser.open(at("idle"));
    await page.until(`document.querySelector(".status-text")?.textContent === "Ready"`, "reading");
    assert.equal(await page.evaluate(`document.querySelector(".start").innerText.replace(/\\s+/g, " ")`), "Start hunting Your first kill starts the session.");
    assert.equal(await page.until(`!document.querySelector(".eta-row").hidden && document.querySelector(".eta-row").textContent`, "the level"), "Lv 42", "no time to level without a rate");
    assert.equal(await page.evaluate(`document.querySelector('.overview [role="progressbar"]').getAttribute("aria-valuenow")`), "64");
    const toGo = await page.until(`!document.querySelector(".to-go").hidden && document.querySelector(".to-go").textContent`, "the EXP to go");
    assert.equal(toGo, `64.44%${(356_916 - 230_000).toLocaleString("en-US")} to go`);
    for (const part of [".pace .hero", ".strip-actions", ".overall", ".books"]) {
      assert.equal(await page.evaluate(`document.querySelector("${part}").checkVisibility()`), false, `${part} has nothing to say yet`);
    }
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // Pause and Resume are one button that keeps the keyboard focus. Fails if the host and plugin
  // action names drift, the strip doesn't say it's paused, or gains keep counting while paused.
  await t.test("Pause turns into Resume, and the session stops counting until it's pressed", async () => {
    const page = await browser.open(at("grind"));
    const pause = `document.querySelector('[data-key="strip-pause"]')`;
    // Shown but off until the session starts, so the three buttons keep their places.
    await page.until(`!${pause}.closest(".strip-actions").hidden && !${pause}.disabled && ${pause}.textContent === "Pause"`, "Pause after the first gain");
    await page.evaluate(`${pause}.focus(); ${pause}.click()`);
    await page.until(`${pause}.textContent === "Resume"`, "Resume");
    assert.equal(await page.evaluate(`document.activeElement === ${pause}`), true, "focus stays on the button");
    assert.equal(await page.until(`document.querySelector(".status-text")?.textContent === "Paused" && document.querySelector(".status-text").textContent`, "the paused line"), "Paused");
    assert.ok(await page.evaluate(`document.querySelector(".strip .dot.paused") !== null && document.querySelector(".overview.dim") !== null`), "the dot and the figures say so");
    // The stand-in gains EXP every two seconds; none of it counts while paused.
    const gained = `[...document.querySelectorAll(".overall > div")].find((d) => d.querySelector("dt").textContent === "EXP gained").querySelector("dd").textContent`;
    const before = await page.until(gained, "EXP gained");
    await new Promise((resolve) => setTimeout(resolve, 4_500));
    assert.equal(await page.evaluate(gained), before, "no gains while paused");
    await page.evaluate(`${pause}.click()`);
    await page.until(`${pause}.textContent === "Pause"`, "Pause again");
    await page.until(`${gained} !== ${JSON.stringify(before)}`, "gains count again");
    assert.equal(await page.evaluate(`document.querySelector(".status-text").textContent`), "Live");
    assert.equal(await page.evaluate(`document.querySelector(".overview.dim")`), null);
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // The Potions row opens for each potion and its cost, from the keyboard too, and stays open and
  // focused while the figures under it repaint. Fails if the row doesn't open, a repaint closes it
  // or takes the keyboard, or the potions don't add up to the row's cost.
  await t.test("the Potions row opens for each potion, and stays open through live readings", async () => {
    const page = await stepped("site");
    await trackerReads(page);
    await advance(page, 120_000);
    const row = `document.querySelector('[data-key="potions-open"]')`;
    await page.until(row, "the Potions row, once potions are counted");
    const subs = `[...document.querySelectorAll(".book-row.sub")].map((d) => [d.querySelector("dt").textContent, d.querySelector("dd").textContent])`;
    assert.deepEqual(await page.evaluate(`[${row}.getAttribute("aria-expanded"), ${subs}.length]`), ["false", 0], "closed to start");
    await page.evaluate(`${row}.focus(), true`);
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await page.until(`${row}.getAttribute("aria-expanded") === "true"`, "opened from the keyboard");
    const [lines, cost] = await page.evaluate(`[${subs}, ${row}.closest(".book-row").querySelector("dd").textContent]`);
    const digits = (text) => Number(text.replace(/\D/g, ""));
    const potions = lines.filter(([name]) => name !== "Per hour");
    assert.ok(potions.length > 0 && potions.every(([name]) => /^[A-Z][a-z ]+ ×[\d,]+$/i.test(name)), JSON.stringify(lines));
    assert.equal(potions.reduce((sum, [, spent]) => sum + digits(spent), 0), digits(cost), "the potions add up to the row");
    await advance(page, 30_000);
    await page.until(`JSON.stringify(${subs}) !== ${JSON.stringify(JSON.stringify(lines))}`, "more potions counted");
    assert.deepEqual(await page.evaluate(`[${row}.getAttribute("aria-expanded"), document.activeElement === ${row}]`), ["true", true], "open, with the keyboard still on it");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // In the narrowest panel (300px, short), the strip, the figures and the rail keep everything in
  // view: wide figures wrap their units rather than cut, and the three buttons keep
  // their words. Fails if anything is clipped, or the page scrolls either way.
  await t.test("the Session view fits the narrowest panel with wide figures", async () => {
    const page = await browser.open(at("grind"), { width: 300, height: 560 });
    await page.until(`!document.querySelector(".strip-actions").hidden && !document.querySelector(".pace .hero").hidden`, "a rate");
    await page.until(`document.fonts.status === "loaded" && document.fonts.check("700 52px Manrope")`, "the figures' font");
    const cut = `(() => {
      document.querySelector(".pace .number-hero").textContent = "999.9k";
      document.querySelector(".eta").textContent = "99h 59m";
      const [rate, gained] = document.querySelectorAll(".overall dd");
      rate.textContent = "999.9k/hr";
      gained.textContent = "9,999,999";
      const view = document.querySelector(".view");
      // Read by screen readers only, so clipped on purpose.
      const parts = [...document.querySelectorAll(".strip *, .session *, .rail *")].filter((e) => e.checkVisibility() && !e.closest("svg") && !e.matches(".visually-hidden"));
      const over = parts.filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflow !== "visible");
      const outside = parts.filter((e) => e.getBoundingClientRect().right > (e.closest(".rail") ? innerWidth : view.getBoundingClientRect().right) + 0.5);
      const sideways = view.scrollWidth > view.clientWidth || document.documentElement.scrollWidth > innerWidth;
      return [...over, ...outside].map((e) => e.className || e.tagName).concat(sideways ? ["sideways"] : []);
    })()`;
    assert.deepEqual(await page.evaluate(cut), []);
    assert.equal(await page.evaluate(`document.documentElement.scrollHeight`), 560, "the page stays in the window");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // With no meso total read yet there's one thing to do, so the view shows only the ask, not a row
  // of dashes; a paused session's mesos/hr reads as old. Fails if the ask is missing or stays once
  // totals come, unknown figures show, or a paused rate stays bright.
  await t.test("with no mesos read the view asks for the inventory, and a paused mesos rate reads as old", async () => {
    const page = await stepped("grind");
    await trackerReads(page);
    const remind = `document.querySelector(".book-remind")`;
    const pace = `document.querySelector(".books .number-hero")`;
    await advance(page, 60_000);
    await page.until(`document.querySelector(".books").checkVisibility()`, "a running session");
    assert.equal(await page.evaluate(`${remind}.checkVisibility() && ${remind}.textContent`), "Open your inventory to count mesos");
    assert.equal(await page.evaluate(`${pace}.checkVisibility()`), false, "no dash for a rate");
    assert.equal(await page.evaluate(`document.querySelectorAll(".book-rows > div").length`), 0, "no rows of dashes");
    assert.deepEqual(page.errors, []);
    page.close();

    const loot = await stepped("loot");
    await trackerReads(loot);
    await advance(loot, 150_000);
    await loot.until(`${pace}.checkVisibility() && /^[\\d.]+K?$/.test(${pace}.textContent)`, "a mesos rate");
    assert.deepEqual(await loot.evaluate(`[${pace}.classList.contains("stale"), ${pace}.title]`), [false, ""], "live while the session runs");
    assert.equal(await loot.evaluate(`${remind}.checkVisibility()`), false, "no ask while totals keep coming");
    await loot.evaluate(`document.querySelector('[data-key="strip-pause"]').click(), true`);
    await advance(loot, 1_000);
    assert.deepEqual(await loot.until(`${pace}.classList.contains("stale") && [true, ${pace}.title]`, "the paused rate"), [true, "Paused"]);
    assert.deepEqual(loot.errors, []);
    loot.close();
  });

  // EXP to go worked out from the percent reads as approximate, and once readings stop the figures
  // dim and say when they were last read. Fails if the "≈" or its tooltip is dropped, or old
  // figures stay bright with no "Last read" line.
  await t.test("EXP to go from the percent shows ≈, and once the bar is covered the figures dim and say when they were last read", async () => {
    const page = await stepped("covered");
    await trackerReads(page);
    await advance(page, 5_000);
    const toGo = `document.querySelector(".to-go")`;
    assert.match(await page.until(`!${toGo}.hidden && ${toGo}.textContent`, "the EXP to go"), /^\d+\.\d\d%≈[\d,]+ to go$/);
    assert.equal(await page.evaluate(`${toGo}.lastElementChild.title`), "Worked out from your EXP percent, so close but not exact");
    assert.deepEqual(await page.evaluate(`[document.querySelector(".overview").classList.contains("dim"), document.querySelector(".pace-stale").textContent]`), [false, ""]);
    // Covered from 30 s on: 16 s after the last reading, the figures are old.
    await advance(page, 36_000);
    await page.until(`document.querySelector(".overview.dim")`, "the dimmed figures");
    assert.match(await page.evaluate(`document.querySelector(".pace-stale").textContent`), /^Last read (1[5-9]|[2-9]\d)s ago$/);
    assert.equal(await page.evaluate(`document.querySelector(".status-text").textContent`), "Can't see your EXP bar");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // Level-ups and EXP lost have a line of their own under the session's figures, worded for one or
  // more. Fails if it stays hidden after a level-up or a death, or says "1 level-ups".
  await t.test("a level-up and a death show under the session's figures", async () => {
    const page = await stepped("levelup");
    await trackerReads(page);
    const extra = `document.querySelector(".overall-extra")`;
    await advance(page, 25_000);
    await page.until(`!document.querySelector(".overall").hidden`, "the session's figures");
    assert.equal(await page.evaluate(`${extra}.checkVisibility()`), false, "nothing to say yet");
    // The stand-in's dice, the same every run: a death or two on the way to level 43.
    await advance(page, 180_000);
    assert.match(await page.until(`${extra}.checkVisibility() && ${extra}.textContent`, "the level-up"), /^1 level-up · [\d,]+ EXP lost$/);
    assert.match(await page.evaluate(`document.querySelector(".eta-row").textContent`), / to Lv 44$/);
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // A past session's Delete is in its opened row, and one press removes it, with Undo like End.
  // Fails if the button has no name of its own, focus is lost with its row instead of moving to
  // Undo, or Undo doesn't bring the row back.
  await t.test("a past session's Delete removes its row, with Undo", async () => {
    const page = await browser.open(at("grind"));
    await page.until(`!document.querySelector(".strip-actions").hidden`, "End after the first gain");
    await page.evaluate(`document.querySelector('[data-key="strip-end"]').click()`);
    // End's recap moves the focus to its Undo when it shows. Wait for that first: on a busy
    // machine it can show after the focus below and take it away.
    await page.until(`document.querySelector(".notice")?.textContent.includes("Saved:")`, "End's recap");
    await page.until(`document.activeElement?.dataset?.key === "notice-undo"`, "focus on End's Undo");
    await page.evaluate(`document.querySelector('.rail [aria-label="History"]').click()`);
    const opener = `document.querySelector(".view .row-open")`;
    await page.until(opener, "the session's row");
    await page.evaluate(`${opener}.click()`);
    const remove = `document.querySelector(".view .row-more .danger-link")`;
    const label = await page.until(`${remove}.checkVisibility() && ${remove}.getAttribute("aria-label")`, "Delete, in the opened row");
    assert.match(label, /^Delete the session from /);
    // Another view and back keeps the row open.
    await page.evaluate(`document.querySelector('.rail [aria-label="Settings"]').click()`);
    await page.evaluate(`document.querySelector('.rail [aria-label="History"]').click()`);
    assert.equal(await page.until(`${opener}?.getAttribute("aria-expanded")`, "History again"), "true");
    // The delete's notice takes the place of End's, and its Undo takes the focus.
    await page.evaluate(`${remove}.focus(); ${remove}.click()`);
    await page.until(`document.querySelector(".notice")?.textContent.includes("Session deleted.")`, "the delete notice");
    assert.equal(await page.until(`document.activeElement?.dataset?.key`, "focus on Undo"), "notice-undo");
    await page.until(`document.querySelector(".view .table") === null && document.querySelector(".view .state.empty")`, "the row gone");
    assert.ok(await page.click("Undo"));
    await page.until(`document.querySelector(".notice")?.textContent.includes("Session restored.")`, "the undo");
    await page.until(`${remove}?.getAttribute("aria-label") === ${JSON.stringify(label)}`, "the row back");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // A click leaves Show more focused, and the tracker redraws its view every second. Fails if a
  // redraw scrolls the view back down to the focused button after the player scrolled up.
  await t.test("after Show more, a redraw leaves the view where the player scrolled it", async () => {
    const page = await browser.open(at("history"));
    await page.until(`document.querySelector('.rail [aria-label="History"]')`, "the rail");
    await page.evaluate(`document.querySelector('.rail [aria-label="History"]').click()`);
    const more = (label) => `[...document.querySelectorAll(".view button")].find((b) => b.textContent === ${JSON.stringify(label)})`;
    await page.until(`${more("Show more")} !== undefined`, "Show more");
    await page.until(stripSettled, "the session's buttons");
    // A real press of the mouse, which focuses the button as it does in the Windows panel.
    const { x, y } = await page.evaluate(`(() => { const b = ${more("Show more")}; b.scrollIntoView({ block: "center" }); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    for (const type of ["mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    await page.until(`${more("Show fewer")} !== undefined && document.activeElement === ${more("Show fewer")}`, "Show fewer, focused");
    await page.evaluate(`document.querySelector(".view").scrollTop = 0`);
    await page.evaluate(redrawsCounted);
    await page.until(`window.__redraws >= 2`, "two redraws of the tracker's view");
    assert.equal(await page.evaluate(`document.querySelector(".view").scrollTop`), 0);
    assert.equal(await page.evaluate(`document.activeElement === ${more("Show fewer")}`), true, "the keyboard keeps its place");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // History redraws every second and What MesoVibe sees with every reading, and a click has to land
  // on the button its press began on. Fails if a redraw during the press swaps the button and the
  // press does nothing, or if redraws don't come back after it.
  await t.test("a press still counts when the view redraws under it", async () => {
    const button = (label) => `[...document.querySelectorAll(".view button")].find((b) => b.textContent === ${JSON.stringify(label)})`;
    const details = `document.querySelector('[data-key="fold-Every detail"]')`;
    const presses = [
      ["history", "History", button("Show more"), `${button("Show fewer")} !== undefined`],
      ["grind", "What MesoVibe sees", details, `${details}?.parentElement.open`],
    ];
    for (const [scenario, tab, control, worked] of presses) {
      const page = await browser.open(at(scenario));
      const rail = `document.querySelector('.rail [aria-label="${tab}"]')`;
      await page.until(rail, "the rail");
      await page.evaluate(`${rail}.click()`);
      await page.until(`${control} != null`, tab);
      await page.until(stripSettled, "the session's buttons");
      // The next redraw is a full interval away, so the press surely spans one.
      await page.evaluate(redrawsCounted);
      await page.until(`window.__redraws >= 1`, `a redraw of ${tab}`);
      const middle = `(() => { const r = ${control}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`;
      await page.evaluate(`${control}.scrollIntoView({ block: "center" })`);
      await page.send("Input.dispatchMouseEvent", { type: "mousePressed", ...(await page.evaluate(middle)), button: "left", clickCount: 1 });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      // Released on the control where it is now, in case anything above it moved meanwhile.
      await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...(await page.evaluate(middle)), button: "left", clickCount: 1 });
      await page.until(worked, `${tab}: the press to count`);
      await page.evaluate(redrawsCounted);
      await page.until(`window.__redraws >= 2`, `${tab} to redraw again after the press`);
      assert.deepEqual(page.errors, []);
      page.close();
    }
  });

  // A view taller than the panel scrolls inside itself, under a strip and beside a rail that stay
  // put. Fails if the page grows with the view instead, which pushes the rail's last icons below
  // the window.
  await t.test("a long view scrolls inside the panel, and the rail stays in the window", async () => {
    const page = await browser.open(at("grind"));
    await openSettings(page);
    await page.until(checked("settings-startup"), "Settings");
    const layout = await page.evaluate(`(() => {
      const view = document.querySelector(".view");
      const lastIcon = [...document.querySelectorAll(".rail-item")].at(-1).getBoundingClientRect();
      return { window: innerHeight, page: document.documentElement.scrollHeight, scrolls: view.scrollHeight > view.clientHeight, lastIcon: lastIcon.bottom };
    })()`);
    assert.ok(layout.scrolls, "Settings is taller than the panel at this size");
    assert.equal(layout.page, layout.window, "the page is no taller than the window");
    assert.ok(layout.lastIcon <= layout.window, `the rail's last icon ends at ${layout.lastIcon}px, past the window's ${layout.window}px`);
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // Safe mode's switch lives in Settings. Fails if the strip's switch returns or Start reading does
  // nothing.
  await t.test("Safe mode has no switch in the strip, and Start reading turns reading back on", async () => {
    const page = await browser.open(at("safe"));
    await page.until(`document.querySelector(".status-text")?.textContent === "Safe mode"`, "Safe mode");
    assert.equal(await page.evaluate(`document.querySelectorAll(".strip [role=switch]").length`), 0);
    // Pressed from the keyboard: the button goes away with Safe mode, and focus stays in the strip.
    await page.evaluate(`(() => { const b = document.querySelector('[data-key="start-reading"]'); b.focus(); b.click(); })()`);
    await page.until(`document.querySelector(".status-text")?.textContent !== "Safe mode"`, "reading again");
    assert.ok(await page.until(`document.activeElement === document.querySelector(".strip")`, "focus kept in the strip"));
    assert.equal(await page.evaluate(`[...document.querySelectorAll("button")].some((b) => b.textContent === "Start reading")`), false);
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // A black screen for a moment is a map change; for long, MesoVibe isn't seeing the game's picture.
  // Fails if a screen that stays black still reads as ready.
  await t.test("a screen that stays black says the EXP bar can't be seen", async () => {
    const page = await browser.open(at("dark"));
    await page.until(`document.querySelector(".status-text")?.textContent === "Can't see your EXP bar"`, "a long dark spell");
    assert.equal(await page.evaluate(`document.querySelector(".help").textContent`), "In Full Screen? Try windowed.");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // At a Full Screen size MesoVibe can't read yet, nothing covers the bar: the player changes a
  // setting in the game. Fails if the panel doesn't say which.
  await t.test("Full Screen that can't be read says what to change in the game", async () => {
    const page = await browser.open(at("fullscreen"));
    await page.until(`document.querySelector(".start-title")?.textContent === "Full Screen size not supported"`, "the Full Screen hint");
    assert.equal(await page.evaluate(`document.querySelector(".status-text").textContent`), "Can't read the game");
    assert.equal(await page.evaluate(`document.querySelector(".help").textContent`), "Try windowed or 1366×768.");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // A blocked capture says what to change and has the button for it, with no extra press. Safe mode
  // is turned on only in Settings. Fails if the fix goes missing or Safe mode is offered here.
  await t.test("a blocked capture says so and how to fix it", async () => {
    const page = await browser.open(at("blocked"));
    await page.until(`document.querySelector(".start-title")?.textContent === "Allow screen recording"`, "the fix");
    assert.equal(await page.evaluate(`document.querySelector(".status-text").textContent`), "Can't see the game");
    assert.match(await page.evaluate(`document.querySelector(".start .help").textContent`), /^Turn on MesoVibe in System Settings, then reopen it\./);
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll(".start button")].map((b) => b.textContent)`), ["Open System Settings", "Try again"]);
    // On another tab the same fix sits in the strip.
    await openSettings(page);
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll(".strip .help button")].map((b) => b.textContent)`), ["Open System Settings", "Try again"]);
    assert.deepEqual(page.errors, []);
    page.close();
  });

  await t.test("Settings keeps MesoVibe with the game, and the mini-HUD can be switched off", async () => {
    const page = await browser.open(at("grind"));
    await page.until(`document.querySelector(".strip")`, "the panel");
    await page.evaluate(`document.querySelector('[aria-label="Settings"]').click()`);
    assert.equal(await page.until(checked("settings-dock"), "the dock switch"), "true");
    assert.equal(await page.evaluate(checked("settings-hud")), "true");
    assert.equal(await page.evaluate(checked("corner-top-right")), "true", "top right by default");
    await page.evaluate(`document.querySelector('[data-key="corner-bottom-left"]').click()`);
    await page.until(`${checked("corner-bottom-left")} === "true"`, "the chosen corner");
    await page.evaluate(`document.querySelector('[data-key="settings-hud"]').click()`);
    await page.until(`${checked("settings-hud")} === "false"`, "the mini-HUD off");
    assert.equal(await page.evaluate(`document.querySelector('[aria-label="Mini-HUD corner"]')`), null, "no corner without a mini-HUD");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // The Sessions switch is the Session Tracker's own setting: on at first, and a press goes to the
  // tracker and comes back in its summary. Fails if the action names drift or Settings doesn't follow.
  await t.test("Settings turns pausing and ending sessions on their own off and on", async () => {
    const page = await browser.open(at("grind"));
    await openSettings(page);
    const auto = `document.querySelector('[data-key="settings-auto"]')`;
    await page.until(`${auto} && !${auto}.disabled`, "the sessions switch, once the tracker runs");
    assert.equal(await page.evaluate(checked("settings-auto")), "true", "on at first");
    await page.evaluate(`${auto}.click()`);
    await page.until(`${checked("settings-auto")} === "false"`, "turned off");
    await page.evaluate(`${auto}.click()`);
    await page.until(`${checked("settings-auto")} === "true"`, "turned on again");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // Settings lists each switch by name; its explanation shows only while the pointer is on it or
  // it has keyboard focus, and screen readers hear it as the switch's description. Fails if the
  // explanations show all the time again, a hint doesn't appear or blocks the next switch, or a
  // name that wraps is centered.
  await t.test("Settings explains each switch in a hint that shows on hover or keyboard focus", async () => {
    const page = await browser.open(at("grind"));
    await openSettings(page);
    await page.until(checked("settings-startup"), "the startup switch");
    const shown = (key) => `document.querySelector('[data-key="${key}"]').checkVisibility()`;
    const hints = ["settings-safe-hint", "settings-startup-note", "settings-auto-hint", "settings-dock-hint", "settings-hud-hint", "settings-price-label-hint"];
    for (const key of hints) assert.equal(await page.evaluate(shown(key)), false, `${key} hidden at first`);
    await page.hover('[data-key="settings-dock"]');
    await page.until(shown("settings-dock-hint"), "the hint on hover");
    assert.equal(await page.evaluate(shown("settings-hud-hint")), false, "only the hovered switch's");
    // The next switch sits under that hint; the pointer reaches it, and its hint takes over.
    await page.hover('[data-key="settings-hud"]');
    await page.until(shown("settings-hud-hint"), "the next switch's hint");
    assert.equal(await page.evaluate(shown("settings-dock-hint")), false);
    const describedBy = `document.getElementById(document.querySelector('[data-key="settings-hud"]').getAttribute("aria-describedby"))?.dataset.key`;
    assert.equal(await page.evaluate(describedBy), "settings-hud-hint");
    await page.evaluate(`document.querySelector('[data-key="settings-safe"]').focus()`);
    await page.until(shown("settings-safe-hint"), "the hint on keyboard focus");
    // What an update check and the price download send is under Privacy, closed until it's wanted.
    const privacy = `document.querySelector('[data-key="fold-Privacy"]')`;
    assert.equal(await page.evaluate(`${privacy}.parentElement.open`), false);
    await page.evaluate(`${privacy}.click()`);
    assert.match(await page.until(`${privacy}.parentElement.open && ${privacy}.parentElement.innerText`, "Privacy open"), /once a day MesoVibe asks GitHub.+Nothing installs until you press Restart/);
    const align = `getComputedStyle(document.querySelector('[data-key="settings-startup"]')).textAlign`;
    assert.equal(await page.evaluate(align), "left");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  await t.test("the mini-HUD shows the level and six figures, or what's wrong", async () => {
    // The band over the card, there only while something needs saying.
    const band = `document.querySelector(".hud-band .hud-note")?.textContent`;
    const boxes = `[...document.querySelectorAll(".hud-box")].map((b) => b.children[0].textContent + "=" + b.children[1].textContent).join("|")`;
    const page = await browser.open(at("grind", "hud.html"));
    // Fails if a figure goes missing, moves box, or the time to level isn't at the session's rate.
    // The hero row first: the 5-minute rate, mesos/hr and the time to level; then the quiet row.
    // EXP/hr takes a lowercase k; mesos and the session's EXP keep their K.
    await page.until(
      `${boxes} === "EXP/hr=43k|Mesos/hr=21.5K|To Lv 43=2h 37m|Overall/hr=48k|EXP gained=+96.4K|Potions/hr=3.12K"`,
      "the six figures",
    );
    const heroes = `[...document.querySelectorAll(".hud-box.hero .hud-figure")].map((f) => getComputedStyle(f).color)`;
    assert.deepEqual(await page.evaluate(heroes), ["rgb(144, 204, 228)", "rgb(141, 206, 155)", "rgb(225, 235, 227)"], "EXP in blue, mesos in green, the time in the card's ink");
    // All well: no band, only a live dot by the level. Fails if the card spends a row on saying so.
    await page.until(`document.querySelector(".hud-level .dot.live")`, "the live dot once a reading arrives");
    assert.equal(await page.evaluate(`document.querySelector(".hud-band")`), null);
    // The card stops at its quieter row: no caption under the figures.
    assert.equal(await page.evaluate(`document.querySelector(".hud").lastElementChild.className`), "hud-grid");
    assert.equal(await page.evaluate(`document.querySelector(".hud-lv").textContent`), "Lv 42");
    assert.equal(await page.evaluate(`document.querySelector(".hud-pct").textContent`), "64.62%");
    assert.deepEqual(page.errors, []);
    page.close();

    // The bar is read but nothing is gained yet: the band asks for the gain over the engine's own
    // level, with no grid of dashes.
    const idle = await browser.open(at("idle", "hud.html"));
    // The band says the same before the first status arrives, so wait for the reading's level.
    await idle.until(`document.querySelector(".hud-lv")?.textContent === "Lv 42"`, "the read level");
    assert.equal(await idle.evaluate(band), "Earn more EXP to start");
    assert.equal(await idle.evaluate(`document.querySelector(".hud-grid")`), null);
    assert.deepEqual(idle.errors, []);
    idle.close();
    // Paused on its own, with no potion counted: fails if the card looks live, drops the time to level
    // (it's at the session's rate, which a pause keeps), shows an unknown
    // where the 5-minute rate is truly 0, or doesn't ask for the pet's potions in a quick slot.
    const paused = await browser.open(at("paused", "hud.html"));
    await paused.until(`${band} === "Paused: no EXP"`, "the pause");
    assert.ok(await paused.evaluate(`document.querySelector(".hud.dim") !== null && document.querySelector(".dot.idle") !== null`));
    assert.equal(
      await paused.evaluate(boxes),
      "EXP/hr=0|Mesos/hr=21.5K|To Lv 43=2h 37m|Overall/hr=48k|EXP gained=+96.4K|Potions/hr=Add pet pots to quick slots",
    );
    assert.equal(
      await paused.evaluate(`new Set([...document.querySelectorAll(".hud-figure")].map((f) => getComputedStyle(f).color)).size`),
      1,
      "every figure muted, the colored ones too",
    );
    paused.close();
    const learning = await browser.open(at("learning", "hud.html"));
    await learning.until(`${band} === "Learning your EXP bar…"`, "learning");
    learning.close();
    const blocked = await browser.open(at("blocked", "hud.html"));
    await blocked.until(`${band} === "Can't capture the game"`, "blocked");
    assert.ok(await blocked.evaluate(`document.querySelector(".dot.danger") !== null`));
    // A problem tints the band behind its words.
    assert.equal(await blocked.evaluate(`getComputedStyle(document.querySelector(".hud-band")).backgroundColor`), "rgb(74, 42, 37)");
    blocked.close();
    // A screen that stays black isn't a map change: fails if the mini-HUD stays green and waits
    // for EXP that will never be read.
    const dark = await browser.open(at("dark", "hud.html"));
    await dark.until(`${band} === "Can't see the EXP bar"`, "a long dark spell");
    assert.ok(await dark.evaluate(`document.querySelector(".dot.warn") !== null`));
    assert.deepEqual(dark.errors, []);
    dark.close();
    // Full Screen at a size MesoVibe can't read: fails if the mini-HUD doesn't say what to change.
    // The problem takes the band and its fix a line of its own, so the figures stay.
    const full = await browser.open(at("fullscreen", "hud.html"));
    await full.until(`${band} === "Can't read Full Screen"`, "the Full Screen note");
    assert.equal(await full.evaluate(`document.querySelector(".hud-tip")?.textContent`), "Try windowed or 1366×768");
    assert.deepEqual(full.errors, []);
    full.close();

    // At the mini-HUD window's own size (app/src/dock.rs), every part sits inside the card and the
    // widest figures, the longest tip and the potion hint fit their box. Fails if the window is too
    // short for the card at its tallest (a tip and the potion hint at once), or a box is too narrow
    // for "999.9K", "+808.8K", "99h 59m", the inventory ask or the hint's lines.
    const dock = readFileSync(join(REPO, "app", "src", "dock.rs"), "utf8");
    const [hudWidth, hudHeight] = ["HUD_WIDTH", "HUD_HEIGHT"].map((name) => Number(new RegExp(`const ${name}: f64 = ([\\d.]+);`).exec(dock)[1]));
    for (const scenario of ["grind", "fullscreen-grind", "paused"]) {
      const small = await browser.open(at(scenario, "hud.html"));
      await small.resize(hudWidth, hudHeight);
      await small.until(`document.querySelector(".hud-grid") && window.innerHeight === ${hudHeight}`, `the card at the mini-HUD's size (${scenario})`);
      if (scenario === "fullscreen-grind") {
        await small.until(`${band} === "Can't read Full Screen"`, "the Full Screen note under a rate");
        assert.equal(await small.evaluate(`document.querySelector(".hud-level").nextElementSibling.className`), "hud-tip", "the tip under the level row");
      }
      // Measured in the figures' own font, not the fallback shown while it loads.
      await small.until(`document.fonts.status === "loaded" && document.fonts.check("700 19px Manrope")`, "the figures' font");
      const cut = `(() => {
        // The widest figures, and with the Full Screen tip the potion hint too: the tallest card.
        const figures = [...document.querySelectorAll(".hud-figure")];
        const widest = ["999.9K", "999.9K", "99h 59m", "999.9K", "+808.8K", "999.9K"];
        figures.forEach((figure, i) => (figure.textContent = widest[i]));
        document.querySelectorAll(".hud-label")[2].textContent = "To Lv 100";
        // The longest tip, the first ask for the inventory.
        const tip = document.querySelector(".hud-tip");
        if (tip) tip.textContent = "Open inventory to start tracking meso rate";
        if (tip && figures[5]) {
          const hint = document.createElement("span");
          hint.className = "hud-hint";
          for (const line of ["Add pet pots", "to quick slots"]) hint.append(Object.assign(document.createElement("span"), { textContent: line }), " ");
          figures[5].replaceWith(hint);
        }
        const card = document.querySelector(".hud").getBoundingClientRect();
        const parts = [...document.querySelectorAll(".hud > *, .hud-box")];
        const out = parts.filter((part) => {
          const r = part.getBoundingClientRect();
          return r.top < card.top || r.bottom > card.bottom - 10 || r.left < card.left || r.right > card.right;
        });
        // The card and its edge, shadow room included, fit the window.
        if (document.querySelector(".hud-edge").getBoundingClientRect().bottom + 8 > window.innerHeight) out.push(document.querySelector(".hud"));
        const grid = document.querySelector(".hud-grid");
        if (grid.scrollWidth > grid.clientWidth) out.push(grid);
        const squeezed = [...document.querySelectorAll(".hud-label, .hud-figure, .hud-note, .hud-tip, .hud-hint > span")].filter(
          (e) => e.scrollWidth > e.clientWidth,
        );
        return [...out, ...squeezed].map((e) => e.className + ": " + e.textContent);
      })()`;
      assert.deepEqual(await small.evaluate(cut), []);
      small.close();
    }
  });

  // Light by default; Dark from Settings, by click or by arrow keys, at once and kept for
  // the next window to open in. Fails if the look doesn't change the page, isn't kept for /look.js,
  // or the keyboard loses its place in the control.
  await t.test("the Look switches the panel between Light and Dark, by click and by arrow keys", async () => {
    const page = await browser.open(at("grind"));
    const look = `document.documentElement.getAttribute("data-look")`;
    const ground = `getComputedStyle(document.body).backgroundColor`;
    await openSettings(page);
    assert.equal(await page.until(checked("look-light"), "the Look control"), "true", "Light to start");
    assert.equal(await page.evaluate(look), "light");
    assert.equal(await page.evaluate(ground), "rgb(255, 253, 247)", "warm paper");
    assert.equal(await page.evaluate(`document.querySelector('[data-key="look-dark"]').tabIndex`), -1, "Tab lands on the chosen look");
    await page.evaluate(`document.querySelector('[data-key="look-dark"]').click()`);
    await page.until(`${look} === "dark"`, "the Dark look");
    assert.equal(await page.evaluate(ground), "rgb(30, 31, 27)");
    await page.until(`${checked("look-dark")} === "true"`, "Dark chosen");
    assert.equal(await page.evaluate(`localStorage.getItem("mesovibe.look")`), "dark", "kept for the next window");
    // An arrow key moves to the other look and picks it, and the keyboard stays on it.
    await page.evaluate(`document.querySelector('[data-key="look-dark"]').focus()`);
    await page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })), true`);
    await page.until(`${look} === "light" && document.activeElement?.getAttribute("data-key") === "look-light"`, "Light from the arrow key, focused");
    assert.equal(await page.evaluate(checked("look-light")), "true");
    // Credits names the figures' font.
    assert.match(await page.evaluate(`document.querySelector('[data-key="fold-Credits"]').parentElement.textContent`), /Manrope/);
    assert.deepEqual(page.errors, []);
    await page.evaluate(`localStorage.removeItem("mesovibe.look"), true`);
    page.close();

    // A panel that opens later shows the look in the settings, whatever this browser kept: Dark
    // with nothing kept, Light over a stale "dark". Fails if the kept copy wins over the choice.
    const later = await browser.open(`${at("grind")}&look=dark`);
    await later.until(`document.querySelector(".strip")`, "the panel");
    assert.equal(await later.evaluate(look), "dark", "the settings' Dark with nothing kept");
    assert.equal(await later.evaluate(`localStorage.getItem("mesovibe.look")`), "dark", "kept for the next window");
    later.close();
    const stale = await browser.open(at("grind"));
    await stale.until(`document.querySelector(".strip")`, "the panel");
    assert.equal(await stale.evaluate(look), "light", "the settings' Light over a stale dark");
    assert.equal(await stale.evaluate(`localStorage.getItem("mesovibe.look")`), "light");
    await stale.evaluate(`localStorage.removeItem("mesovibe.look"), true`);
    stale.close();
  });

  // /look.js runs before a page is drawn and trusts only "dark": anything else, or nothing kept,
  // starts Light. The panel and the mini-HUD load it before their styles and code; the price label
  // and the chat overlay never do. Fails if a page can flash the wrong look, or look.js trusts any
  // string.
  await t.test("look.js starts a page in the kept look, and in Light for anything else", async () => {
    for (const name of ["index.html", "hud.html"]) {
      const html = readFileSync(join(REPO, "ui", name), "utf8");
      const script = html.indexOf('<script src="/look.js"></script>');
      assert.ok(script !== -1 && script < html.indexOf("stylesheet") && script < html.indexOf('type="module"'), `${name} loads look.js first`);
    }
    for (const name of ["label.html", "chat.html"]) assert.ok(!readFileSync(join(REPO, "ui", name), "utf8").includes("look.js"), `${name} has no look`);
    const page = await browser.open(at("grind"));
    await page.until(`document.querySelector(".strip")`, "the panel");
    const start = (kept) => `(async () => {
      ${kept === null ? `localStorage.removeItem("mesovibe.look")` : `localStorage.setItem("mesovibe.look", ${JSON.stringify(kept)})`};
      document.documentElement.removeAttribute("data-look");
      new Function(await (await fetch("/look.js")).text())();
      return document.documentElement.getAttribute("data-look");
    })()`;
    assert.equal(await page.evaluate(start("dark")), "dark");
    assert.equal(await page.evaluate(start(null)), "light", "nothing kept");
    assert.equal(await page.evaluate(start("purple")), "light", "an unknown look");
    await page.evaluate(`localStorage.removeItem("mesovibe.look"), true`);
    // With browser storage turned off, look.js starts Light and a look still applies, with no
    // error. Fails if either lets the storage error through, which would stop the panel starting.
    const off = `(async () => {
      Object.defineProperty(window, "localStorage", { configurable: true, get() { throw new DOMException("The operation is insecure.", "SecurityError"); } });
      document.documentElement.removeAttribute("data-look");
      new Function(await (await fetch("/look.js")).text())();
      const started = document.documentElement.getAttribute("data-look");
      const { applyLook } = await import("/src/look.ts");
      applyLook("dark", true);
      return [started, document.documentElement.getAttribute("data-look")];
    })()`;
    assert.deepEqual(await page.evaluate(off), ["light", "dark"]);
    page.close();
  });

  // An install set up before there was a choice of look stays Dark, the look it had, and is offered
  // the Light look once, with Try it and Keep dark; a new install and a player who already has a
  // look never see the line. Fails if an update changes the look before the player answers, the
  // line shows to the wrong player, a button doesn't do what it says, or the line takes the keyboard.
  await t.test("an updated install stays Dark and is offered the Light look once", async () => {
    const line = textOf("strip-look");
    const look = `document.documentElement.getAttribute("data-look")`;
    const page = await browser.open(at("updated"));
    await page.until(`${line}?.startsWith("New light look")`, "the one-time line");
    assert.equal(await page.evaluate(look), "dark", "Dark until the player answers");
    assert.equal(await page.evaluate(`document.querySelector('[data-key="strip-look"]').contains(document.activeElement)`), false, "it doesn't take focus");
    await page.evaluate(`document.querySelector('[data-key="look-try"]').click()`);
    await page.until(`${look} === "light"`, "Light at once");
    assert.equal(await page.until(line, "the confirmation"), "Light look on. Change it in Settings.");
    await openSettings(page);
    assert.equal(await page.until(checked("look-light"), "the Look control"), "true", "kept as the choice");
    // The confirmation goes after ten seconds. Fails if it stays in the strip.
    await page.evaluate(`(() => { const now = Date.now; Date.now = () => now() + 11_000; return true; })()`);
    await page.until(`${line} === ""`, "the confirmation gone");
    assert.deepEqual(page.errors, []);
    page.close();

    // Pressed from the keyboard, Keep dark goes with the line and the keyboard stays on the strip.
    // Fails if focus falls back to the page's start.
    const keep = await browser.open(at("updated"));
    await keep.until(`${line}?.startsWith("New light look")`, "the one-time line");
    await keep.evaluate(`(() => { const b = document.querySelector('[data-key="look-keep-dark"]'); b.focus(); b.click(); return true; })()`);
    await keep.until(`${line} === ""`, "gone for good");
    assert.equal(await keep.evaluate(look), "dark");
    assert.equal(await keep.evaluate(`document.activeElement === document.querySelector(".strip")`), true, "focus on the strip");
    keep.close();

    // A pick in Settings answers the line too, so its Keep dark can't undo the pick afterwards.
    // Fails if the line, or a confirmation, stays after the player chose in Settings.
    const picked = await browser.open(at("updated"));
    await picked.until(`${line}?.startsWith("New light look")`, "the one-time line");
    await openSettings(picked);
    await picked.until(`document.querySelector('[data-key="look-light"]')`, "the Look control");
    await picked.evaluate(`document.querySelector('[data-key="look-light"]').click()`);
    await picked.until(`${look} === "light"`, "Light from Settings");
    assert.equal(await picked.evaluate(line), "", "no line, and no confirmation");
    assert.deepEqual(picked.errors, []);
    picked.close();

    // Dark shows as chosen while nothing is saved; picking it in Settings still saves it and ends
    // the line. Fails if a pick of the look already shown does nothing there.
    const dark = await browser.open(at("updated"));
    await dark.until(`${line}?.startsWith("New light look")`, "the one-time line");
    await openSettings(dark);
    assert.equal(await dark.until(checked("look-dark"), "the Look control"), "true", "Dark shows as chosen");
    await dark.evaluate(`document.querySelector('[data-key="look-dark"]').click(), true`);
    await dark.until(`${line} === ""`, "the line gone after picking Dark");
    assert.equal(await dark.evaluate(look), "dark");
    dark.close();

    for (const scenario of ["first", "grind"]) {
      const other = await browser.open(at(scenario));
      await other.until(`document.querySelector(".status-text")?.textContent`, scenario);
      assert.equal(await other.evaluate(line), "", `no line (${scenario})`);
      other.close();
    }
    const cleanup = await browser.open(at("grind"));
    await cleanup.until(`document.querySelector(".strip")`, "the panel");
    await cleanup.evaluate(`localStorage.removeItem("mesovibe.look"), true`);
    cleanup.close();
  });

  // A look the app can't save goes back to the saved one, with no unhandled error, rather than
  // staying up until the next start drops it. Fails if a failed save leaves the new look showing.
  await t.test("a look that can't be saved goes back to the saved one", async () => {
    const page = await browser.open(at("lookfail"));
    await openSettings(page);
    assert.equal(await page.until(checked("look-light"), "the Look control"), "true");
    await page.evaluate(`document.querySelector('[data-key="look-dark"]').click(), true`);
    await page.until(`document.documentElement.getAttribute("data-look") === "light" && ${checked("look-light")} === "true"`, "back to Light");
    assert.equal(await page.evaluate(`localStorage.getItem("mesovibe.look")`), "light", "the kept copy too");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // The mini-HUD keeps its dark forest card in either look, apart from the light panel, and still
  // keeps the look the player picked for the next time it opens. Fails if the card follows the
  // panel's ground, or loses its lighter edge.
  await t.test("the mini-HUD keeps its forest card in both looks", async () => {
    const page = await browser.open(at("grind", "hud.html"));
    await page.until(`window.mockLook && document.querySelector(".hud")`, "the card");
    const face = `getComputedStyle(document.querySelector(".hud")).backgroundColor`;
    const edge = `getComputedStyle(document.querySelector(".hud-edge"))`;
    await page.until(`${face} === "rgb(36, 54, 48)"`, "forest");
    assert.deepEqual(await page.evaluate(`[${edge}.backgroundColor, ${edge}.paddingTop]`), ["rgb(91, 120, 106)", "1px"], "a lighter forest edge");
    await page.evaluate(`window.mockLook("dark"), true`);
    assert.equal(await page.evaluate(`document.documentElement.getAttribute("data-look")`), "dark");
    assert.equal(await page.evaluate(face), "rgb(36, 54, 48)", "the same card in Dark");
    assert.deepEqual(await page.evaluate(`[${edge}.backgroundColor, ${edge}.paddingTop]`), ["rgb(91, 120, 106)", "1px"]);
    // Kept for the next time the card opens, for a player who never opens the panel. Fails if a
    // card opened without the panel starts bright each time.
    assert.equal(await page.evaluate(`localStorage.getItem("mesovibe.look")`), "dark", "kept");
    assert.deepEqual(page.errors, []);
    await page.evaluate(`localStorage.removeItem("mesovibe.look"), true`);
    page.close();

    // A card that opens after the player chose Dark asks the app and starts Dark, with nothing
    // kept in this browser. Fails if it shows Light until the next change.
    const later = await browser.open(`${at("grind", "hud.html")}&look=dark`);
    await later.until(`document.documentElement.getAttribute("data-look") === "dark" && document.querySelector(".hud")`, "the app's look");
    assert.equal(await later.evaluate(face), "rgb(36, 54, 48)");
    assert.deepEqual(later.errors, []);
    later.close();

    // An install updated from before there was a choice, with no look picked, gets Dark from the
    // app: a player who only sees the card isn't switched to Light without being asked.
    const updated = await browser.open(at("updated", "hud.html"));
    await updated.until(`document.documentElement.getAttribute("data-look") === "dark" && document.querySelector(".hud")`, "Dark for an updated install");
    assert.equal(await updated.evaluate(face), "rgb(36, 54, 48)");
    assert.deepEqual(updated.errors, []);
    await updated.evaluate(`localStorage.removeItem("mesovibe.look"), true`);
    updated.close();
  });

  // A problem puts a pale ground of its color behind the strip, with its words and dot. Fails if the
  // tint goes, or a problem shows by color alone.
  await t.test("a problem tints the strip", async () => {
    const page = await browser.open(at("blocked"));
    await page.until(`document.querySelector(".strip-status.danger")`, "the blocked status");
    assert.equal(await page.evaluate(`getComputedStyle(document.querySelector(".strip")).backgroundColor`), "rgb(253, 228, 225)");
    assert.equal(await page.evaluate(`document.querySelector(".status-text").textContent`), "Can't see the game");
    page.close();
  });

  // A chat line as the host hands it over (host/src/chat.rs), with a one-pixel picture: these tests
  // look at what the panel does with lines, not at the pictures.
  const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const chatLine = (id, channel, { continues = false, gaps = 0, words = [[0, 4], [6, 10]] } = {}) =>
    ({ id, channel, atMs: 1_762_234_857_000 + id * 1000, continues, gaps, width: 10, height: 16, png: PIXEL, words });
  const say = (lines) => `window.mockChat(${JSON.stringify(lines)}), true`;

  // Fails if lines land in the wrong tab, unread counts drift, the rest of a long line splits off, a
  // line that arrives twice shows twice, or the missing-lines marker or the overlay controls break.
  await t.test("the Chat view splits whisper, party and friend lines and counts what's unread", async () => {
    const page = await browser.open(at("levelup"));
    await page.until(`document.querySelector(".strip") && window.mockChat`, "the panel");
    const lines = [
      chatLine(1, "whisper"),
      chatLine(2, "whisper", { continues: true, words: [[0, 10]] }),
      chatLine(3, "party", { gaps: 1 }),
      chatLine(4, "friend", { gaps: 1 }),
    ];
    await page.evaluate(say(lines));
    await page.evaluate(say(lines));
    const badge = `document.querySelector(".rail-badge").textContent`;
    assert.equal(await page.until(badge, "the unread count"), "3", "the rest of a long line isn't another message");
    assert.equal(await page.evaluate(`document.querySelector('[aria-label^="Chat"]').getAttribute("aria-label")`), "Chat, 3 unread");

    await page.evaluate(`document.querySelector('[aria-label^="Chat"]').click()`);
    await page.until(`document.querySelector('[data-key="chat-tab-whisper"]')?.getAttribute("aria-selected") === "true"`, "whispers first");
    assert.equal(await page.until(`${badge} === "2" && ${badge}`, "the whisper read"), "2");
    assert.equal(await page.evaluate(`document.querySelectorAll(".chat-message").length`), 1);
    assert.equal(await page.evaluate(`document.querySelectorAll(".chat-message .chat-word").length`), 3, "both lines' words in one message");
    assert.match(await page.evaluate(`document.querySelector(".chat-text").getAttribute("aria-label")`), /^Whisper message at /);
    // The game draws a line whole once it moves up, and it comes again under its id: the whole
    // picture takes the cut one's place, and isn't another unread line.
    await page.evaluate(say([chatLine(1, "whisper", { words: [[0, 10]] })]));
    await page.until(`document.querySelectorAll(".chat-message .chat-word").length === 2`, "the whole picture in place");
    assert.equal(await page.evaluate(`document.querySelectorAll(".chat-message").length`), 1);
    assert.equal(await page.evaluate(badge), "2", "not another unread line");

    const partyTab = `document.querySelector('[data-key="chat-tab-party"]')`;
    assert.equal(await page.evaluate(`${partyTab}.getAttribute("aria-label")`), "Party, 1 unread");
    await page.evaluate(`${partyTab}.click()`);
    await page.until(`${badge} === "1"`, "the party line read");
    // A party line while the Party tab is open is read at once; the reader lost track in between.
    await page.evaluate(say([chatLine(5, "party", { gaps: 2 })]));
    await page.until(`document.querySelectorAll(".chat-message").length === 2`, "the new party line");
    assert.equal(await page.evaluate(badge), "1");
    assert.equal(await page.evaluate(`document.querySelector(".chat-gap")?.textContent`), "Some lines may be missing");

    // In Settings, chat over the game starts off with its choices hidden; turned on, they show.
    await openSettings(page);
    const overlaySwitch = `document.querySelector('[data-key="chat-overlay"]')`;
    const pick = (channel) => `document.querySelector('[data-key="chat-overlay-${channel}"]')`;
    assert.equal(await page.evaluate(`${overlaySwitch}.getAttribute("aria-checked")`), "false");
    assert.equal(await page.evaluate(`${pick("whisper")}`), null, "no choices while it's off");
    await page.evaluate(`${overlaySwitch}.click()`);
    await page.until(`${overlaySwitch}.getAttribute("aria-checked") === "true"`, "chat over the game on");
    assert.equal(await page.until(`${pick("whisper")}?.textContent`, "the overlay's chat types"), "✓Whispers");
    await page.evaluate(`${pick("whisper")}.click()`);
    await page.until(`${pick("whisper")}.getAttribute("aria-pressed") === "false"`, "whispers off the overlay");
    assert.equal(await page.evaluate(`${pick("whisper")}.textContent`), "Whispers");
    assert.equal(await page.evaluate(`${pick("party")}.getAttribute("aria-pressed")`), "true");
    // Each chat type's color: green whispers, pink party and orange friends to start, named, and a
    // pick sticks.
    const swatch = (channel, name) => `document.querySelector('[data-key="chat-color-${channel}-${name}"]')`;
    for (const [channel, name] of [["whisper", "green"], ["party", "pink"], ["friend", "orange"]]) {
      assert.equal(await page.evaluate(`${swatch(channel, name)}.getAttribute("aria-checked")`), "true", `${channel} in ${name}`);
    }
    await page.evaluate(`${swatch("party", "cyan")}.click()`);
    await page.until(`${swatch("party", "cyan")}.getAttribute("aria-checked") === "true"`, "party in cyan");
    assert.equal(await page.evaluate(`${swatch("party", "pink")}.getAttribute("aria-checked")`), "false");
    assert.equal(await page.evaluate(`${swatch("whisper", "green")}.getAttribute("aria-checked")`), "true", "only party changed");
    assert.equal(await page.evaluate(`${swatch("party", "cyan")}.getAttribute("aria-label")`), "Cyan");
    // Where it sits: on the left side to start, and a pick sticks.
    const place = (position) => `document.querySelector('[data-key="chat-position-${position}"]')`;
    assert.equal(await page.evaluate(`${place("left")}.getAttribute("aria-checked")`), "true");
    await page.evaluate(`${place("right")}.click()`);
    await page.until(`${place("right")}.getAttribute("aria-checked") === "true"`, "chat on the right");
    assert.equal(await page.evaluate(`${place("left")}.getAttribute("aria-checked")`), "false");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // The Prices tab: search by name, keys, the item's detail and chart, Recently checked with Undo,
  // and the world switch. Fails if a search result can't be reached from the keyboard, the detail
  // loses its figures or chart sentence, the Cozy link opens nothing, or a world change leaves the
  // old world's price on screen.
  await t.test("the Prices tab finds an item, shows its price and chart, and keeps it in Recently checked", async () => {
    const page = await browser.open(at("prices"));
    await page.until(`document.querySelector(".strip")`, "the panel");
    await page.evaluate(`document.querySelector('[aria-label="Prices"]').click()`);
    const movers = `[...document.querySelectorAll('[data-key="price-movers-rows"] button.price-row')]`;
    await page.until(`${movers}.length === 4`, "Biggest moves");
    assert.equal(await page.evaluate(`${movers}[0].innerText.replace(/\\s+/g, " ")`), "Work Gloves 1.5M ▲ 25% up 25% this week", "the arrow seen, the words heard");
    assert.equal(await page.evaluate(`${movers}[0].querySelector('[aria-hidden="true"]').textContent`), "▲ 25%");
    assert.equal(await page.evaluate(textOf("price-how")), "Point at an item in game, or search.", "the price label is on");

    const field = `document.querySelector('[data-key="price-search"]')`;
    assert.deepEqual(await page.evaluate(`[${field}.placeholder, ${field}.getAttribute("aria-label")]`), ["Find an item", "Find an item"], "named for screen readers too");
    const type = (text) => page.evaluate(`(() => { const f = ${field}; f.focus(); f.value = ${JSON.stringify(text)}; f.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    const press = (key, target = field) => page.evaluate(`${target}.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }))`);
    await type("ilbi");
    const options = `document.querySelectorAll('#price-results [role="option"]')`;
    await page.until(`${options}.length === 1`, "one result");
    assert.equal(await page.evaluate(textOf("price-count")), "1 item", "the count is announced");
    await press("ArrowDown");
    assert.equal(await page.evaluate(`${field}.getAttribute("aria-activedescendant")`), "price-result-0");
    await press("Enter");
    await page.until(`${textOf("price-title")} === "Ilbi Throwing Stars"`, "the item's detail");
    assert.equal(await page.evaluate(`document.querySelector('[data-key="price-usual"] .price-figure').textContent`), "21M");
    assert.equal(await page.evaluate(`${textOf("price-change")}.replace("up 8% this week", "")`), "▲ 8% this week");
    assert.match(
      await page.evaluate(`document.querySelector('[data-key="price-chart"]').getAttribute("aria-label")`),
      /^Usual price over 30 days: from [\d.]+[KM] to 21M, high [\d.]+[KM] (today|on [A-Z][a-z]{2} \d{1,2}), low [\d.]+[KM] on [A-Z][a-z]{2} \d{1,2}\.$/,
    );
    assert.equal(await page.evaluate(`document.querySelector('[data-key="price-chart"]').getAttribute("role")`), "img");
    assert.equal(await page.evaluate(`${field}.value`), "", "the field is cleared for the next search");
    await page.evaluate(`document.querySelector('[data-key="price-open"]').click()`);
    assert.deepEqual(await page.evaluate("window.__mockPricePages"), [{ id: 2070006, world: "windia" }]);
    const recent = `[...document.querySelectorAll('[data-key="price-recent-rows"] button.price-row')].map((b) => b.querySelector(".price-name").textContent)`;
    // The item on show is in full above, so Recently checked lists only the others.
    assert.equal(await page.evaluate(`document.querySelector('[data-key="price-recent"]').hidden`), true);
    await type("subi");
    await page.until(`${options}.length === 1`, "another result");
    await press("ArrowDown");
    await press("Enter");
    assert.deepEqual(await page.until(`${recent}.length && ${recent}`, "Recently checked"), ["Ilbi Throwing Stars"]);
    assert.equal(await page.evaluate(`${textOf("price-how")} ?? null`), null, "the how-to line gives way to an item");
    await page.evaluate(`document.querySelector('[data-key="price-recent-rows"] button.price-row').click()`);
    await page.until(`${textOf("price-title")} === "Ilbi Throwing Stars"`, "back to the first item");

    // Another world's prices at once, with no download.
    await page.evaluate(`document.querySelector('[data-key="price-world-zenith"]').click()`);
    await page.until(`document.querySelector('[data-key="price-usual"] .price-figure')?.textContent === "10.5M"`, "Zenith's price");
    assert.equal(await page.evaluate(checked("price-world-zenith")), "true");
    assert.match(await page.evaluate(textOf("price-source")), /^ · \d{1,2}:\d\d [AP]M$/, "when the prices are from, after the credit");

    // No match says so; Esc goes back to the item shown.
    await type("ilbbi");
    await page.until(`${textOf("price-none")} === 'No item called "ilbbi"'`, "no match");
    await press("Escape");
    await page.until(`${textOf("price-title")} === "Ilbi Throwing Stars"`, "back to the item");

    // "/" finds an item from anywhere in the tab.
    await page.evaluate(`document.activeElement.blur()`);
    await press("/", "document.body");
    assert.equal(await page.evaluate(`document.activeElement === ${field}`), true);

    // Clear, then Undo.
    await page.evaluate(`document.querySelector('[data-key="price-recent-clear"]').click()`);
    await page.until(`document.querySelector('[data-key="price-recent"]').innerText.startsWith("List cleared")`, "the cleared notice");
    await page.evaluate(`document.querySelector('[data-key="price-recent-undo"]').click()`);
    assert.deepEqual(await page.until(`${recent}.length && ${recent}`, "Recently checked back"), ["Subi Throwing Stars"]);

    // An item Cozy doesn't price shows its NPC price, never a made-up market one.
    await type("red potion");
    await page.until(`document.querySelector('#price-results [role="option"]')`, "Red Potion");
    await page.evaluate(`document.querySelector('#price-results [role="option"]').click()`);
    assert.equal(
      await page.until(textOf("price-no-market"), "no market price"),
      "No Free Market price yet",
    );
    assert.match(await page.evaluate(`document.querySelector(".view .key-value").innerText.replace(/\\s+/g, " ")`), /^NPC pays 5$/);

    // Settings has the same world choice and says what the download sends.
    await page.evaluate(`document.querySelector('[aria-label="Settings"]').click()`);
    assert.equal(await page.until(checked("settings-price-world-zenith"), "Settings' world"), "true");
    assert.match(await page.evaluate(textOf("settings-price-note")), /^Prices: a few times a day MesoVibe downloads them from mesovibe\.com.+Nothing about you or your game is sent\.$/);
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // Old prices are muted and dated; with none downloaded, search still lists the game's items and
  // their NPC prices. Fails if old prices look current, the offline line is missing, or an item
  // without a market price shows a made-up one.
  await t.test("old prices are muted and dated, and with none yet search still gives NPC prices", async () => {
    const old = await browser.open(at("pricesold"));
    await old.until(`document.querySelector(".strip")`, "the panel");
    await old.evaluate(`document.querySelector('[aria-label="Prices"]').click()`);
    assert.match(await old.until(textOf("price-note"), "the age line"), /^Prices from [A-Z][a-z]{2} \d{1,2}, .+\. Can't reach the price service\.$/);
    assert.equal(await old.evaluate(`document.querySelector(".prices-tab").classList.contains("stale")`), true);
    const move = `document.querySelector('[data-key="price-movers-rows"] .move.up')`;
    await old.until(move, "a mover");
    assert.equal(await old.evaluate(`getComputedStyle(${move}).color`), "rgb(86, 102, 105)", "muted, not green");
    assert.deepEqual(old.errors, []);
    old.close();

    const offline = await browser.open(at("pricesoffline"));
    await offline.until(`document.querySelector(".strip")`, "the panel");
    await offline.evaluate(`document.querySelector('[aria-label="Prices"]').click()`);
    assert.equal(await offline.until(textOf("price-note"), "the offline line"), "Prices download when you're online.");
    assert.equal(await offline.evaluate(`document.querySelector('[data-key="price-movers"]').hidden`), true);
    const field = `document.querySelector('[data-key="price-search"]')`;
    await offline.evaluate(`(() => { const f = ${field}; f.focus(); f.value = "red potion"; f.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    await offline.until(`document.querySelector('#price-results [role="option"]')`, "a result");
    await offline.evaluate(`document.querySelector('#price-results [role="option"]').click()`);
    assert.equal(await offline.until(textOf("price-no-market"), "no market price"), "Prices haven't downloaded yet", "not that Cozy has none");
    assert.match(await offline.evaluate(`document.querySelector(".view .key-value").innerText.replace(/\\s+/g, " ")`), /^NPC pays 5$/);
    await offline.evaluate(`(() => { const f = ${field}; f.focus(); f.value = "roger"; f.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    await offline.until(`document.querySelector('#price-results [role="option"]')`, "a result");
    await offline.evaluate(`document.querySelector('#price-results [role="option"]').click()`);
    await offline.until(`${textOf("price-no-market")} === "Can't be traded"`, "untradeable");
    assert.deepEqual(offline.errors, []);
    offline.close();
  });

  // Fails if Settings and What MesoVibe sees swap back, or a view goes missing from the rail.
  // Pointing at an item in game shows it in the open Prices tab and adds it to Recently checked,
  // but never while the player is typing a search; a name the game gives several items offers
  // them to pick from. Fails if the tab ignores pointing, or clears what the player typed.
  await t.test("the Prices tab follows the item pointed at in game, unless a search is being typed", async () => {
    const page = await browser.open(at("prices"));
    await page.until(`document.querySelector(".strip")`, "the panel");
    await page.evaluate(`document.querySelector('[aria-label="Prices"]').click()`);
    await page.until(textOf("price-how"), "the Prices tab");
    await page.until(`typeof window.__mockPoint === "function"`, "pointing hooked up");
    await page.evaluate(`window.__mockPoint([1082000])`);
    await page.until(`${textOf("price-title")} === "Work Gloves"`, "the item pointed at");

    const field = `document.querySelector('[data-key="price-search"]')`;
    await page.evaluate(`(() => { const f = ${field}; f.focus(); f.value = "subi"; f.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    await page.until(`document.querySelectorAll('#price-results [role="option"]').length === 1`, "a search under way");
    await page.evaluate(`window.__mockPoint([2070006])`);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(await page.evaluate(`${field}.value`), "subi", "what the player typed stays");
    assert.equal(await page.evaluate(`document.querySelectorAll('#price-results [role="option"]').length`), 1, "the results stay");

    await page.evaluate(`(() => { const f = ${field}; f.value = ""; f.dispatchEvent(new Event("input", { bubbles: true })); f.blur(); })()`);
    await page.evaluate(`window.__mockPoint([2000002, 2000000])`);
    await page.until(`${textOf("price-which")} === "Which item was it?"`, "the items to pick from");
    const which = `[...document.querySelectorAll('[data-key="price-which-list"] button.price-row')].map((b) => b.querySelector(".price-name").textContent)`;
    assert.deepEqual(await page.evaluate(which), ["White Potion", "Red Potion"]);
    await page.evaluate(`document.querySelector('[data-key="price-which-list"] button.price-row').click()`);
    await page.until(`${textOf("price-title")} === "White Potion"`, "the item picked");
    // The gloves pointed at first are in Recently checked, under the item on show.
    const recent = `[...document.querySelectorAll('[data-key="price-recent-rows"] button.price-row')].map((b) => b.querySelector(".price-name").textContent)`;
    await page.until(`${recent}.includes("Work Gloves")`, "Recently checked");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // A name MesoVibe is still learning offers the items it could be: a pick goes back with the name's
  // token and shows the item; "None of these" goes back with none. While the label is learning the
  // game's letters, the how-to line and What MesoVibe sees say so. Fails if a stuck name can't be
  // taught from the tab, or the first minutes go unexplained.
  await t.test("a name being learned is taught from the Prices tab, and learning is explained", async () => {
    const page = await browser.open(`${at("prices")}&tooltips=learning`);
    await page.until(`document.querySelector(".strip")`, "the panel");
    await page.evaluate(`document.querySelector('[aria-label="Prices"]').click()`);
    await page.until(`${textOf("price-how")}?.startsWith("Point at a few items")`, "the learning how-to line");
    await page.until(`typeof window.__mockPoint === "function"`, "pointing hooked up");
    const stuck = (token) =>
      `window.__mockPoint({ ids: [], stuck: { token: ${token}, candidates: [{ name: "Work Gloves", ids: [1082000] }, { name: "Mystery Hat", ids: [9999] }] } })`;
    const names = `[...document.querySelectorAll('[data-key="price-teach-list"] button.price-row')].map((b) => b.querySelector(".price-name").textContent)`;
    await page.evaluate(stuck(7));
    await page.until(`${textOf("price-teach")} === "Which item is this?"`, "the items it could be");
    assert.deepEqual(await page.evaluate(names), ["Work Gloves", "Mystery Hat"]);
    await page.evaluate(`document.querySelector('[data-key="price-teach-list"] button.price-row').click()`);
    await page.until(`${textOf("price-title")} === "Work Gloves"`, "the item picked");
    assert.deepEqual(await page.evaluate(`window.__mockTaught`), [[7, "Work Gloves"]]);
    await page.evaluate(stuck(8));
    await page.until(`${textOf("price-teach")} === "Which item is this?"`, "the next name being learned");
    await page.evaluate(`document.querySelector('[data-key="price-teach-none"]').click()`);
    await page.until(`document.querySelector('[data-key="price-teach"]') === null`, "the list closed");
    assert.deepEqual(await page.evaluate(`window.__mockTaught`), [[7, "Work Gloves"], [8, null]]);
    await page.evaluate(`document.querySelector('[aria-label="What MesoVibe sees"]').click()`);
    assert.match(await page.until(textOf("sees-item-names"), "the item names line"), /^Item namesLearning$/);
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // Item prices is on at first, and What MesoVibe sees lists the item names it reads only while
  // it's on. Fails if the switch or the disclosure drifts from what's read.
  await t.test("Settings switches item prices, and What MesoVibe sees lists item names only while it's on", async () => {
    const page = await browser.open(at("grind"));
    const show = (name) => page.evaluate(`document.querySelector('.rail [aria-label="${name}"]').click()`);
    await page.until(`document.querySelector(".rail")`, "the panel");
    await show("What MesoVibe sees");
    assert.equal(await page.until(textOf("sees-item-names"), "the item names row"), "Item namesWhen you point at one");
    assert.match(await page.evaluate(textOf("sees-tooltips")), /^Item names: the item you point at while your inventory, equipment window, an NPC shop or storage is open/);
    await show("Settings");
    assert.equal(await page.until(checked("settings-price-label"), "the item prices switch"), "true");
    await page.evaluate(`document.querySelector('[data-key="settings-price-label"]').click()`);
    await page.until(`${checked("settings-price-label")} === "false"`, "item prices off");
    await show("What MesoVibe sees");
    await page.until(`document.querySelector(".never") && document.querySelector('[data-key="sees-tooltips"]') === null && document.querySelector('[data-key="sees-item-names"]') === null`, "no item names");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // The label over the game: the usual price, "usual", the week's move and the world's credit;
  // old prices muted with their date; no market price, what an NPC shop pays. Fails if a state's
  // words or tone drift from the design.
  await t.test("the price label shows the price, move and world, muted and dated when old, or what an NPC pays", async () => {
    const page = await browser.open(at("label", "label.html"));
    await page.until(textOf("label-price"), "the label");
    assert.equal(await page.evaluate(textOf("label-price")), "21M");
    assert.equal(await page.evaluate(textOf("label-move")), "▲ 8% week");
    assert.equal(await page.evaluate(`document.querySelector('[data-key="label-move"]').classList.contains("up")`), true);
    assert.equal(await page.evaluate(textOf("label-credit")), "Windia · Cozy Markets");
    assert.equal(await page.evaluate(`document.querySelector(".label-frame").style.width`), "236px", "as wide as the tooltip");
    // The card itself, edge to edge with the tooltip: in MesoVibe a style attribute is dropped, which
    // drew the card only as wide as its text and 8px left of the tooltip.
    assert.deepEqual(
      await page.evaluate(`(() => { const r = document.querySelector(".label-edge").getBoundingClientRect(); return [r.left, r.width]; })()`),
      [8, 236],
    );
    // The game tooltip's navy whichever look the panel has: the label page never loads the look,
    // and its colors don't follow one. Fails if the label takes the panel's colors.
    const labelColors = `[".label-card", ".label-price", ".label-credit", ".label-move"].map((s) => { const c = getComputedStyle(document.querySelector(s)); return c.backgroundColor + "/" + c.color; }).join("|")`;
    const navy = await page.evaluate(labelColors);
    assert.match(navy, /^rgb\(47, 50, 96\)\//, "tooltip navy");
    await page.evaluate(`document.documentElement.setAttribute("data-look", "dark"), true`);
    assert.equal(await page.evaluate(labelColors), navy, "the same in the Dark look");
    // No row cuts off its letters (the credit's "y" lost its tail in a tight line box).
    assert.equal(await page.evaluate(`[...document.querySelectorAll(".label-card > *")].every((row) => row.scrollHeight <= row.clientHeight)`), true);
    assert.deepEqual(page.errors, []);
    page.close();

    // Without a week of prices: the price in full digits and no move at all, never a "—".
    const fresh = await browser.open(at("labelnew", "label.html"));
    await fresh.until(textOf("label-price"), "the label without a week");
    assert.equal(await fresh.evaluate(textOf("label-price")), "1,050");
    assert.equal(await fresh.evaluate(`document.querySelector('[data-key="label-move"]')`), null);
    assert.equal(await fresh.evaluate(`document.body.innerText.includes("—")`), false);
    fresh.close();

    // An untradable copy: what tradable copies sell for, muted, and the word in the move's place.
    const untradable = await browser.open(at("labeluntradable", "label.html"));
    await untradable.until(textOf("label-price"), "the untradable label");
    assert.equal(await untradable.evaluate(textOf("label-price")), "1.33M");
    assert.equal(await untradable.evaluate(textOf("label-untradable")), "Untradable");
    assert.equal(await untradable.evaluate(`document.querySelector('[data-key="label-move"]')`), null);
    assert.equal(await untradable.evaluate(`document.querySelector(".label-frame").classList.contains("stale")`), true);
    untradable.close();

    // A scrolled copy, or one with stats off the base: what plain copies sell for, muted, and how
    // this one differs in the move's place, on one row even in the narrowest card. Fails if a
    // scrolled pair of gloves shows the plain price as its own, or the word pushes out of the card.
    for (const [scenario, word] of [
      ["labelscrolled", "Scrolled"],
      ["labelabove", "Above avg"],
      ["labelbelow", "Below avg"],
      ["labelmixed", "Mixed stats"],
    ]) {
      const copy = await browser.open(at(scenario, "label.html"));
      await copy.until(textOf("label-price"), scenario);
      assert.equal(await copy.evaluate(textOf("label-price")), "1,999");
      assert.equal(await copy.evaluate(textOf("label-copy")), word);
      assert.equal(await copy.evaluate(`document.querySelector('[data-key="label-move"]')`), null);
      assert.equal(await copy.evaluate(`document.querySelector(".label-frame").classList.contains("stale")`), true);
      // Beside the widest price the label writes in full, in a card as wide as an equip's tooltip.
      // (A card narrowed to its 180px least, for a game drawn smaller than its own size, has too
      // little room beside a five-digit price for any word in the move's place, "Untradable" and
      // "▲ 8% week" included.)
      const fits = `(() => { document.querySelector(".label-frame").style.width = "236px"; document.querySelector('[data-key="label-price"]').textContent = "99,999"; const row = document.querySelector(".label-top"); return [...row.children].every((c) => c.getBoundingClientRect().right <= row.getBoundingClientRect().right + 0.5); })()`;
      assert.equal(await copy.evaluate(fits), true, `${word} fits beside 99,999`);
      copy.close();
    }

    // While a name's letters are being learned: the same card says so, and where to teach it.
    for (const [scenario, top, second] of [
      ["labellearn", "Learning item names", "Point at a few more items"],
      ["labelpick", "Learning this name", "Pick it in the Prices tab"],
    ]) {
      const learning = await browser.open(at(scenario, "label.html"));
      await learning.until(textOf("label-learning"), scenario);
      assert.equal(await learning.evaluate(textOf("label-learning")), top);
      assert.equal(await learning.evaluate(textOf("label-credit")), second);
      assert.equal(await learning.evaluate(`document.querySelector('[data-key="label-price"]')`), null);
      assert.equal(await learning.evaluate(`document.querySelector(".label-edge").getBoundingClientRect().height`), 52);
      learning.close();
    }

    const old = await browser.open(at("labelold", "label.html"));
    await old.until(textOf("label-price"), "the old label");
    assert.match(await old.evaluate(textOf("label-credit")), /^Windia · Cozy Markets · from [A-Z][a-z]{2} \d{1,2}$/);
    assert.equal(await old.evaluate(`document.querySelector(".label-frame").classList.contains("stale")`), true);
    assert.equal(await old.evaluate(`getComputedStyle(document.querySelector('[data-key="label-move"]')).color === getComputedStyle(document.querySelector(".label-credit")).color`), true, "the move muted, never re-colored");
    old.close();

    const npc = await browser.open(at("labelnpc", "label.html"));
    await npc.until(textOf("label-price"), "the NPC label");
    assert.equal(await npc.evaluate(textOf("label-price")), "NPC pays 30");
    assert.equal(await npc.evaluate(textOf("label-credit")), "No Free Market price");
    npc.close();
  });

  await t.test("the rail lists Session, History, Prices and Chat, then Settings, then What MesoVibe sees", async () => {
    const page = await browser.open(at("grind"));
    await page.until(`document.querySelector(".rail")`, "the rail");
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll(".rail-item")].map((b) => b.getAttribute("title"))`), [
      "Session",
      "History",
      "Prices",
      "Chat",
      "Settings",
      "What MesoVibe sees",
    ]);
    page.close();
  });

  // Split chat: the lines in the player's colors, the newest last, on the game's own chat-box wash.
  // Fails if the wash changes shade, covers more than the lines or leaves the box's edges, a line
  // that arrives twice shows twice, or a color change doesn't reach them.
  await t.test("the chat overlay shows the newest lines in their colors, each once, and nothing before one", async () => {
    const page = await browser.open(`${at("levelup", "chat.html")}&position=above-chat`);
    await page.until(`window.mockChat && window.mockChoice`, "the overlay");
    assert.equal(await page.evaluate(`document.querySelector(".split-chat")`), null, "nothing over the game yet");
    const lines = [chatLine(1, "whisper"), chatLine(2, "whisper", { continues: true }), chatLine(3, "party")];
    await page.evaluate(say(lines));
    await page.evaluate(say(lines));
    await page.until(`document.querySelectorAll(".split-message").length === 2`, "two messages");
    assert.equal(await page.evaluate(`document.querySelectorAll(".split-line").length`), 3, "each line once");
    assert.equal(await page.evaluate(`document.querySelectorAll(".split-line.rest").length`), 1, "the rest of the long line");
    assert.match(await page.evaluate(`document.querySelector(".split-message").getAttribute("aria-label")`), /^Whisper message at /);
    // The game draws a line whole once it moves up; it comes again under its id, in its place.
    const partyWidth = `document.querySelectorAll(".split-message")[1].querySelector(".chat-picture").getBoundingClientRect().width`;
    const cutWidth = await page.evaluate(partyWidth);
    await page.evaluate(say([{ ...chatLine(3, "party"), width: 20 }]));
    await page.until(`${partyWidth} > ${cutWidth * 1.5}`, "the whole picture in its place");
    assert.equal(await page.evaluate(`document.querySelectorAll(".split-line").length`), 3, "still each line once");
    const colors = `[...document.querySelectorAll(".split-message")].map((m) => getComputedStyle(m).color)`;
    assert.deepEqual(await page.evaluate(colors), ["rgb(102, 255, 102)", "rgb(255, 136, 204)"], "the settings' colors to start");
    await page.evaluate(
      `window.mockChoice({ channels: { whisper: true, party: true, friend: true }, colors: { whisper: "#66ff66", party: "#ffff00", friend: "#ffaa44" }, position: "above-chat" }), true`,
    );
    await page.until(`${colors}[1] === "rgb(255, 255, 0)"`, "party in yellow");
    await page.evaluate(
      `window.mockChoice({ channels: { whisper: false, party: true, friend: true }, colors: { whisper: "#66ff66", party: "#ffff00", friend: "#ffaa44" }, position: "above-chat" }), true`,
    );
    await page.until(`document.querySelectorAll(".split-message").length === 1`, "whispers off");
    const wash = await page.evaluate(`(() => {
      const list = document.querySelector(".split-chat");
      const { left, width, bottom, height } = list.getBoundingClientRect();
      return { color: getComputedStyle(list).backgroundColor, left, width, bottom, height };
    })()`);
    const [innerWidth, innerHeight] = await page.evaluate(`[innerWidth, innerHeight]`);
    assert.equal(wash.color, "rgba(0, 0, 0, 0.5)", "the game's chat-box shade");
    assert.deepEqual([wash.left, wash.width, wash.bottom], [0, innerWidth, innerHeight], "the box's width, on its top edge");
    assert.ok(wash.height < innerHeight / 2, `only as tall as the lines, not ${wash.height}px of ${innerHeight}`);
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // A box at the game's side: the same wash and text size, against the chosen edge, with a long
  // line wrapping at the box's width. Fails if the box leaves its edge, the text isn't the game's
  // size, or a long line runs past the box instead of wrapping.
  await t.test("the chat overlay in a box at the game's side keeps the game's text size and wraps long lines", async () => {
    const page = await browser.open(at("levelup", "chat.html"));
    await page.until(`window.mockChat && window.mockChoice`, "the overlay");
    const choice = (position) =>
      `window.mockChoice({ channels: { whisper: true, party: true, friend: true }, colors: { whisper: "#00ffff", party: "#00ffff", friend: "#00ffff" }, position: "${position}" }), true`;
    await page.evaluate(choice("right"));
    // Wider than the box: three words, of which two fit on a row.
    const long = { ...chatLine(1, "friend"), width: 420, words: [[0, 140], [142, 280], [282, 420]] };
    await page.evaluate(say([long, chatLine(2, "whisper")]));
    await page.until(`document.querySelectorAll(".side-message").length === 2`, "two messages in the box");
    const box = await page.evaluate(`(() => {
      const list = document.querySelector(".side-chat.right");
      const { right, bottom } = list.getBoundingClientRect();
      const words = [...list.querySelector(".side-message").querySelectorAll(".chat-word")].map((w) => w.getBoundingClientRect());
      return {
        color: getComputedStyle(list).backgroundColor,
        right,
        bottom,
        rows: new Set(words.map((w) => Math.round(w.top))).size,
        height: words[0].height,
        reach: Math.max(...words.map((w) => w.right)),
      };
    })()`);
    const [innerWidth, innerHeight] = await page.evaluate(`[innerWidth, innerHeight]`);
    const gamePixel = innerWidth / 300;
    assert.equal(box.color, "rgba(0, 0, 0, 0.5)", "the game's chat-box shade");
    assert.deepEqual([box.right, box.bottom], [innerWidth, innerHeight], "against the right edge, newest at the bottom");
    assert.ok(Math.abs(box.height - 16 * gamePixel) < 0.5, `a row is 16 game pixels tall, not ${box.height}px`);
    assert.equal(box.rows, 2, "the long line wraps");
    assert.ok(box.reach <= box.right, "no word runs past the box");
    await page.evaluate(choice("left"));
    await page.until(`document.querySelector(".side-chat.left")?.getBoundingClientRect().left === 0`, "against the left edge");
    await page.evaluate(choice("above-chat"));
    await page.until(`document.querySelectorAll(".split-message").length === 2`, "back above the chat box");
    assert.deepEqual(page.errors, []);
    page.close();
  });

  // The website (web/main.js): a link to a question, clicked, arrived at or reached with Back,
  // opens its answer, and the FAQ link opens none. Fails if a link lands on a closed answer, the
  // question's id changes, or a broken address throws.
  await t.test("the website opens the question a link points to", async () => {
    const site = pathToFileURL(join(REPO, "web", "index.html")).href;
    const loaded = `document.readyState === "complete" && document.getElementById("what-it-sees") !== null`;
    const isOpen = `document.getElementById("what-it-sees").open`;
    const openCount = `document.querySelectorAll("details[open]").length`;

    const arrived = await browser.open(`${site}#what-it-sees`);
    await arrived.until(loaded, "the website");
    assert.equal(await arrived.evaluate(isOpen), true, "open on arrival");
    assert.deepEqual(arrived.errors, []);
    arrived.close();

    const page = await browser.open(site);
    await page.until(loaded, "the website");
    assert.equal(await page.evaluate(isOpen), false, "closed until a link asks for it");
    await page.evaluate(`document.querySelector('a[href="#faq"]').click()`);
    assert.equal(await page.evaluate(`document.getElementById("faq").open`), undefined, "the FAQ link sets nothing on its section");
    assert.equal(await page.evaluate(openCount), 0, "and opens no answer");
    await page.evaluate(`document.querySelector('a[href="#what-it-sees"]').click()`);
    assert.equal(await page.evaluate(isOpen), true, "opened by the link");
    assert.equal(await page.evaluate(openCount), 1, "and no other");
    await page.evaluate(`document.getElementById("what-it-sees").open = false; history.back()`);
    await page.until(`location.hash === "#faq"`, "Back to the FAQ link");
    await page.evaluate(`history.forward()`);
    await page.until(isOpen, "the answer reopened by Forward");
    assert.deepEqual(page.errors, []);
    page.close();

    const broken = await browser.open(`${site}#%E0`);
    await broken.until(loaded, "the website at a broken address");
    assert.equal(await broken.evaluate(openCount), 0, "a broken address opens nothing");
    assert.deepEqual(broken.errors, [], "and throws nothing");
    broken.close();
  });

  // The Docs (web/docs.js): one page shows at a time, the one a link names or the one holding the
  // heading, step or question it names, with the right computer's steps showing. Fails if a link
  // lands on the wrong page, on hidden steps or a closed answer, or a broken address throws.
  await t.test("the Docs show the page a link points to", async () => {
    const docs = pathToFileURL(join(REPO, "web", "docs", "index.html")).href;
    const loaded = `document.readyState === "complete" && document.querySelector(".doc-page.current") !== null`;
    const current = `document.querySelector(".doc-page.current").id`;
    const shown = `document.querySelectorAll(".doc-page").length - document.querySelectorAll(".doc-page:not(.current)").length`;

    const first = await browser.open(docs);
    await first.until(loaded, "the Docs");
    assert.equal(await first.evaluate(current), "introduction", "no address: the first page");
    assert.equal(await first.evaluate(shown), 1, "and only that page");
    await first.evaluate(`document.querySelector('.docs-nav a[href="#loot"]').click()`);
    await first.until(`document.querySelector(".doc-page.current").id === "loot"`, "the Loot page from the sidebar");
    assert.equal(await first.evaluate(`document.querySelector('.docs-nav a[aria-current="page"]').getAttribute("href")`), "#loot");
    assert.ok(await first.evaluate(`document.querySelector(".pager .next").textContent.includes("Potions")`), "Next is Potions");
    assert.deepEqual(first.errors, []);
    first.close();

    // The toggle switches the steps and On this page; a link to a Mac heading then shows the macOS
    // steps again. Windows is picked first, so this holds on any computer the test runs on.
    const setup = await browser.open(`${docs}#setup`);
    await setup.until(loaded, "the Docs' Setup page");
    const tocHas = (prefix) => setup.evaluate(`[...document.querySelectorAll(".toc-list a")].some((a) => a.getAttribute("href").startsWith(${JSON.stringify(prefix)}))`);
    await setup.evaluate(`document.getElementById("tab-windows").click()`);
    assert.equal(await setup.evaluate(`document.getElementById("setup-windows").hidden`), false, "the toggle shows Windows");
    assert.equal(await setup.evaluate(`document.getElementById("setup-mac").hidden`), true, "and hides macOS");
    assert.equal(await tocHas("#mac-"), false, "On this page has no Mac headings");
    await setup.evaluate(`location.hash = "#mac-permission"`);
    await setup.until(`!document.getElementById("setup-mac").hidden`, "the macOS steps from a link to a Mac heading");
    assert.equal(await setup.evaluate(current), "setup");
    assert.equal(await setup.evaluate(`document.getElementById("setup-windows").hidden`), true, "the Windows steps hide");
    assert.equal(await tocHas("#mac-permission"), true, "On this page lists the heading");
    assert.deepEqual(setup.errors, []);
    setup.close();

    const question = await browser.open(`${docs}#no-price`);
    await question.until(loaded, "the Docs at a question");
    assert.equal(await question.evaluate(current), "troubleshooting");
    assert.equal(await question.evaluate(`document.getElementById("no-price").open`), true, "its answer is open");
    assert.deepEqual(question.errors, []);
    question.close();

    const broken = await browser.open(`${docs}#%E0`);
    await broken.until(loaded, "the Docs at a broken address");
    assert.equal(await broken.evaluate(current), "introduction", "a broken address shows the first page");
    assert.deepEqual(broken.errors, [], "and throws nothing");
    broken.close();
  });
});

// The home page's download area and the version line (web/main.js), and both website pages
// against the accessibility checker, in headless Chrome. Pages are served from web/ by a small
// server here, with a stand-in /api/release, so no network is needed.
test("the website", { skip: CHROME ? false : "no Chrome found (set MESOVIBE_CHROME)", timeout: 180_000 }, async (t) => {
  const { createServer } = await import("node:http");
  const { extname } = await import("node:path");
  const WEB = join(REPO, "web");
  const TYPES = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".webp": "image/webp", ".woff2": "font/woff2", ".webm": "video/webm", ".mp4": "video/mp4" };
  let release = () => ({ status: 502, body: "{}" });
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url, "http://x").pathname);
    if (path === "/api/release") {
      const answer = release();
      if (!answer) return; // Never answers, like a stalled request.
      response.writeHead(answer.status, { "Content-Type": "application/json" });
      return response.end(answer.body);
    }
    const file = join(WEB, path.endsWith("/") ? `${path}index.html` : path);
    try {
      const body = readFileSync(file);
      response.writeHead(200, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream" });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await launch();
  t.after(async () => {
    await browser.close();
    server.closeAllConnections();
    server.close();
  });

  const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
  const IPAD = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
  const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

  // What each download area shows: the phone note, or its links in order with the primary one marked.
  // The hero's is also recorded when the page first finishes parsing, before anything is shown, so a
  // swap a visitor could see would fail here.
  const RECORD = `document.addEventListener("DOMContentLoaded", () => {
    const a = document.querySelector("[data-download]");
    window.__atParse = a.querySelector(".download-phone") ? "phone" : [...a.querySelectorAll(".download-choice [data-os]")].map((l) => l.dataset.os + (l.classList.contains("button") ? "*" : "")).join(" ");
  });`;
  const areas = `[...document.querySelectorAll("[data-download]")].map((a) => a.querySelector(".download-phone") ? "phone" : [...a.querySelectorAll(".download-choice [data-os]")].map((l) => l.dataset.os + (l.classList.contains("button") ? "*" : "")).join(" "))`;
  const loaded = `document.readyState === "complete" && document.querySelectorAll("[data-download]").length === 2`;

  // Fails if Mac visitors stop getting macOS first, everyone else (and anyone without JavaScript)
  // stops getting Windows first, or a phone or tablet gets download buttons it can't use.
  await t.test("each kind of computer gets the right download first, and phones get the note", async () => {
    const cases = [
      ["Mac", { userAgent: MAC, platform: "MacIntel" }, "mac* windows"],
      ["Windows", { userAgent: WINDOWS, platform: "Win32" }, "windows* mac"],
      ["Linux", { userAgent: LINUX, platform: "Linux x86_64" }, "windows* mac"],
      ["iPhone", { userAgent: IPHONE, platform: "iPhone", touch: 5 }, "phone"],
      ["iPad", { userAgent: IPAD, platform: "MacIntel", touch: 5 }, "phone"],
      ["Android", { userAgent: ANDROID, platform: "Linux armv8l", touch: 5 }, "phone"],
    ];
    for (const [name, options, expected] of cases) {
      const page = await browser.open(`${origin}/`, { width: 1280, height: 900, ...options, init: RECORD });
      await page.until(loaded, `the home page as ${name}`);
      assert.deepEqual(await page.evaluate(areas), [expected, expected], name);
      assert.equal(await page.evaluate("window.__atParse"), expected, `${name}: the hero is set before it's shown`);
      if (expected === "phone") assert.equal(await page.evaluate(`document.querySelectorAll("[data-copy-link]").length`), 2, `${name}: Copy link`);
      assert.deepEqual(page.errors, [], name);
      await page.close();
    }
    const off = await browser.open(`${origin}/`, { width: 1280, height: 900, userAgent: MAC, platform: "MacIntel", javascript: false });
    await off.until(`document.readyState === "complete"`, "the home page without JavaScript");
    assert.deepEqual(await off.evaluate(areas), ["windows* mac", "windows* mac"], "without JavaScript, Windows first");
    await off.close();
  });

  // Fails if starting a download stops showing that computer's next steps in the clicked area, with
  // focus on them, or touches the other area.
  await t.test("starting a download shows that computer's next steps where it was clicked", async () => {
    for (const [name, options, os, file] of [
      ["Windows", { userAgent: WINDOWS, platform: "Win32" }, "windows", "MesoVibe-Setup.exe"],
      ["Mac", { userAgent: MAC, platform: "MacIntel" }, "mac", "MesoVibe.dmg"],
    ]) {
      const page = await browser.open(`${origin}/`, { width: 1280, height: 900, ...options });
      await page.until(loaded, `the home page as ${name}`);
      // Keep the tab on the page: the download link would otherwise leave it. Added after the page's
      // own handler, so the page still sees an ordinary click.
      await page.evaluate(`window.addEventListener("click", (e) => e.preventDefault())`);
      await page.evaluate(`document.querySelector('[data-download] .download-choice a[data-os="${os}"]').click()`);
      await page.until(`document.querySelector("[data-download] .download-steps")`, `${name}: the steps`);
      assert.equal(await page.evaluate(`document.querySelector("[data-download] .download-steps").dataset.steps`), os);
      assert.equal(await page.evaluate(`document.activeElement.tagName + " " + document.activeElement.textContent`), `H3 Downloading ${file}`);
      assert.match(await page.evaluate(`document.querySelector("[data-download] .download-steps a[href^='#']").getAttribute("href")`), /^#(safe-to-install|mac-permission)$/);
      assert.equal(await page.evaluate(`document.querySelectorAll("[data-download]")[1].querySelector(".download-steps")`), null, `${name}: the closing area is unchanged`);
      assert.deepEqual(page.errors, [], name);
      await page.close();
    }
  });

  // Fails if the line under the download stops showing a newer release from /api/release, shows
  // anything when the answer is an error, odd or slow, or leaves the version written into the page.
  await t.test("the version line follows /api/release and keeps its own values otherwise", async () => {
    const line = `document.querySelector("[data-release-version]").textContent + " " + document.querySelector("[data-release-date]").textContent`;
    const written = await (async () => {
      release = () => ({ status: 502, body: "{}" });
      const page = await browser.open(`${origin}/`, { width: 1280, height: 900 });
      await page.until(loaded, "the home page");
      await new Promise((resolve) => setTimeout(resolve, 300));
      const value = await page.evaluate(line);
      await page.close();
      return value;
    })();
    assert.match(written, /^\d+\.\d+\.\d+ [A-Z][a-z]{2} \d{1,2}$/, "the written-in version and date");

    release = () => ({ status: 200, body: JSON.stringify({ version: "9.8.7", date: "2031-01-05T23:30:00.000Z" }) });
    const newer = await browser.open(`${origin}/`, { width: 1280, height: 900 });
    await newer.until(`document.querySelector("[data-release-version]").textContent === "9.8.7"`, "the newer release");
    assert.equal(await newer.evaluate(line), "9.8.7 Jan 5, 2031", "a date from another year shows its year, in UTC");
    await newer.close();

    for (const [label, answer] of [
      ["odd data", () => ({ status: 200, body: JSON.stringify({ version: "next", date: "soon" }) })],
      ["no answer", () => null],
    ]) {
      release = answer;
      const page = await browser.open(`${origin}/`, { width: 1280, height: 900 });
      await page.until(loaded, `the home page (${label})`);
      await new Promise((resolve) => setTimeout(resolve, label === "no answer" ? 3500 : 300));
      assert.equal(await page.evaluate(line), written, label);
      assert.deepEqual(page.errors, [], label);
      await page.close();
    }
    release = () => ({ status: 502, body: "{}" });
  });

  // Fails if the hero clip stops playing on screen, keeps playing (and using battery) scrolled away,
  // ignores a Pause when it scrolls back, or plays or downloads for a visitor who asked for less motion.
  await t.test("the hero clip plays on screen, Pause holds, and less motion keeps it still", async () => {
    const video = `document.querySelector("[data-clip] video")`;
    const state = `(${video}.paused ? "paused" : "playing") + " " + document.querySelector(".clip-pause").textContent`;
    const settle = () => new Promise((resolve) => setTimeout(resolve, 400));
    // What the page and the clip were doing, for the message when the clip never plays.
    const clip = `JSON.stringify({ page: document.visibilityState, lessMotion: matchMedia("(prefers-reduced-motion: reduce)").matches, button: document.querySelector(".clip-pause")?.textContent ?? null, file: ${video}.currentSrc.split("/").pop(), readyState: ${video}.readyState, networkState: ${video}.networkState, error: ${video}.error?.code ?? null, paused: ${video}.paused, time: ${video}.currentTime })`;
    // No preference for motion, whatever the computer is set to: CI machines often ask for less.
    const page = await browser.open(`${origin}/`, { width: 1440, height: 900, reducedMotion: false });
    try {
      await page.until(`document.querySelector(".clip-pause") && ${video}.currentTime > 0.2`, "the clip playing");
    } catch (error) {
      throw new Error(`the clip never played: ${await page.evaluate(clip)}`, { cause: error });
    }
    assert.equal(await page.evaluate(state), "playing Pause");
    await page.evaluate(`window.scrollTo(0, document.body.scrollHeight)`);
    await page.until(`${video}.paused`, "the clip pausing off screen");
    await page.evaluate(`window.scrollTo(0, 0)`);
    await page.until(`!${video}.paused`, "the clip playing again on screen");
    await page.evaluate(`document.querySelector(".clip-pause").click()`);
    assert.equal(await page.evaluate(state), "paused Play");
    await page.evaluate(`window.scrollTo(0, document.body.scrollHeight)`);
    await settle();
    await page.evaluate(`window.scrollTo(0, 0)`);
    await settle();
    assert.equal(await page.evaluate(state), "paused Play", "Pause holds when the clip scrolls back");
    await page.evaluate(`document.querySelector(".clip-pause").click()`);
    await page.until(`!${video}.paused`, "Play starts it again");
    assert.deepEqual(page.errors, []);
    await page.close();

    const calm = await browser.open(`${origin}/`, { width: 1440, height: 900, reducedMotion: true });
    await calm.until(`document.querySelector(".clip-pause")`, "the clip's button");
    await settle();
    assert.equal(await calm.evaluate(state), "paused Play", "less motion: the still, with Play");
    assert.equal(await calm.evaluate(`performance.getEntriesByType("resource").filter((e) => /\\.(webm|mp4)$/.test(e.name)).length`), 0, "less motion: the clip isn't downloaded");
    assert.deepEqual(calm.errors, []);
    await calm.close();
  });

  // Fails when a change breaks a WCAG A or AA rule the checker can see on either page, in either
  // color scheme, on a wide screen or a phone: a missing label or name, low contrast, a broken
  // landmark or heading order.
  await t.test("every page passes the accessibility checker in both color schemes, wide and narrow", async () => {
    const axe = readFileSync(join(REPO, "node_modules", "axe-core", "axe.min.js"), "utf8");
    for (const path of ["/", "/docs/", "/donate/"]) {
      for (const scheme of ["light", "dark"]) {
        for (const width of [1440, 390]) {
          const page = await browser.open(`${origin}${path}`, { width, height: 900, scheme, reducedMotion: true });
          await page.until(`document.readyState === "complete"`, `${path} ${scheme} ${width}`);
          await page.evaluate(axe);
          const found = await page.evaluate(`axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] } }).then((r) => r.violations.map((v) => v.id + ": " + v.nodes.map((n) => n.target.join(" ")).slice(0, 3).join(", ")))`);
          assert.deepEqual(found, [], `${path} ${scheme} ${width}px`);
          await page.close();
        }
      }
    }
  });

  // Fails if the header jumps between the pages, scrolls away or overflows a small phone, or the
  // Docs fade in before picking the page to show, flashing an empty column.
  await t.test("the header stays put between the home page, the Docs and Donate, and on top as they scroll", async () => {
    const layout = `[".site-header", ".site-header .brand", ...[...document.querySelectorAll(".header-links > *")].map((_, i) => ".header-links > :nth-child(" + (i + 1) + ")")].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return s + " " + [r.x, r.y, r.width, r.height].map(Math.round).join(","); })`;
    for (const width of [1512, 1100]) {
      const seen = {};
      for (const path of ["/", "/docs/", "/donate/"]) {
        const page = await browser.open(`${origin}${path}`, { width, height: 800, reducedMotion: true });
        await page.until(`document.readyState === "complete" && document.fonts.status === "loaded"`, `${path} at ${width}px`);
        seen[path] = await page.evaluate(layout);
        await page.evaluate(`window.scrollTo(0, 1500)`);
        assert.equal(await page.evaluate(`document.querySelector(".site-header").getBoundingClientRect().top`), 0, `${path} at ${width}px: the header stays on top`);
        await page.close();
      }
      assert.deepEqual(seen["/docs/"], seen["/"], `the Docs at ${width}px`);
      assert.deepEqual(seen["/donate/"], seen["/"], `Donate at ${width}px`);
    }
    // 305px is a 320px window on a desktop that draws a 15px scrollbar, as Windows does, so this
    // fails here too and not only on such machines.
    for (const path of ["/", "/donate/"]) {
      for (const width of [305, 320, 390]) {
        const page = await browser.open(`${origin}${path}`, { width, height: 700, reducedMotion: true });
        await page.until(`document.readyState === "complete" && document.fonts.status === "loaded"`, `${path} at ${width}px`);
        const inner = `document.querySelector(".site-header-inner")`;
        assert.ok(await page.evaluate(`${inner}.scrollWidth <= ${inner}.clientWidth`), `${path}: the header fits at ${width}px`);
        await page.close();
      }
    }

    // What each page shows in the first frame it draws, where a fade from the other page lands.
    const init = `addEventListener("pagereveal", (e) => requestAnimationFrame(() => sessionStorage.setItem("frame:" + location.pathname, (e.viewTransition ? "fade " : "no fade ") + (document.querySelector(".doc-page.current")?.id ?? "-"))));`;
    const page = await browser.open(`${origin}/`, { width: 1280, height: 800, reducedMotion: false, init });
    await page.until(`document.readyState === "complete"`, "the home page");
    // Chrome skips the fade when the click comes before the page's first frame, sooner than any
    // visitor could click, so wait for that frame.
    await page.until(`sessionStorage.getItem("frame:/")`, "the home page's first frame");
    await page.evaluate(`sessionStorage.clear()`);
    await page.evaluate(`document.querySelector('.header-links a[href="/docs/"]').click()`);
    await page.until(`location.pathname === "/docs/" && document.readyState === "complete"`, "the Docs");
    await page.until(`sessionStorage.getItem("frame:/docs/")`, "the Docs' first frame");
    assert.equal(await page.evaluate(`sessionStorage.getItem("frame:/docs/")`), "fade introduction");
    await page.evaluate(`document.querySelector('.header-links a[href="/#faq"]').click()`);
    await page.until(`location.pathname === "/" && document.readyState === "complete"`, "the home page again");
    await page.until(`sessionStorage.getItem("frame:/")`, "the home page's first frame");
    assert.equal(await page.evaluate(`sessionStorage.getItem("frame:/")`), "fade -");
    assert.deepEqual(page.errors, []);
    await page.close();
  });
});
