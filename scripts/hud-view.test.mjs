// What the mini-HUD card says in each state (ui/src/hudview.ts): which message wins the status
// band, which tip shows under the level row, and what each of the six boxes shows before its number
// exists. Node runs the TypeScript directly (type stripping).
import { test } from "node:test";
import assert from "node:assert/strict";

import { boxMinutes, hudView } from "../ui/src/hudview.ts";
import { hudSummary } from "../ui/src/ipc.ts";

const capturing = (over = {}) => ({
  reading: true,
  state: "capturing",
  game: { width: 1366, height: 768, scale: 2 },
  fullScreen: false,
  exp: { level: 42, exp: 230_640, expShown: true, pctHundredths: 6462, needed: 356_916, confirmed: true },
  unreadable: null,
  error: null,
  chat: null,
  calibration: "confirmed",
  askLevel: null,
  stale: false,
  atMs: 0,
  ...over,
});
const grind = (over = {}) => ({
  expPerHour: 48_210,
  recentExpPerHour: 43_412,
  expGained: 96_420,
  level: 42,
  pctHundredths: 6462,
  minutesToLevel: 174.5,
  lootPerHour: 21_480,
  ...over,
});
const view = (status, summary, over = {}) =>
  hudView({ status, summary, longDark: false, fullScreenUnread: false, stale: false, time: () => "4:30 PM", ...over });

// Fails if a message other than the most urgent one takes the band, or the name shows while
// something is wrong.
test("the band says what's wrong first, then a pause, then learning or waiting, then the name", () => {
  assert.deepEqual(view(capturing(), grind()).band, { text: null, tone: "live" });
  assert.deepEqual(view(capturing(), grind({ paused: true, autoPaused: true })).band, { text: "Paused: no EXP", tone: "idle" });
  assert.deepEqual(view(capturing(), grind({ paused: true })).band, { text: "Paused", tone: "idle" });
  // A covered EXP bar outranks the pause it may have caused.
  assert.deepEqual(view(capturing({ unreadable: "no_text" }), grind({ paused: true })).band, { text: "Can't see the EXP bar", tone: "warn" });
  assert.deepEqual(view(capturing({ state: "blocked" }), grind()).band, { text: "Can't capture the game", tone: "danger" });
  // Still learning is live, so a pause outranks it.
  assert.deepEqual(view(capturing({ unreadable: "learning" }), grind({ paused: true })).band.text, "Paused");
  assert.deepEqual(view(capturing({ unreadable: "learning" }), null).band, { text: "Learning your EXP bar…", tone: "live" });
  // Nothing counts until the player gives the level the bar doesn't show, so it outranks a pause.
  assert.deepEqual(view(capturing({ askLevel: "ask" }), grind({ paused: true })).band, { text: "Enter your level", tone: "warn" });
  assert.deepEqual(view(capturing(), null).band, { text: "Earn more EXP to start", tone: "live" });
  assert.deepEqual(view(null, null).band.text, "Earn more EXP to start");
  // Value: protects=the card says Live only beside fresh figures; fails_when=the band stays live
  // while the figures are dimmed as stale, or before the first status arrives; why_new=the card's
  // Live word is new, and only the all-well band was checked; seam=none; no_claim=how hud.ts draws it
  assert.deepEqual(view(capturing(), grind(), { stale: true }).band, { text: null, tone: "idle" });
  assert.equal(view(capturing(), grind(), { stale: true }).dim, true);
  assert.deepEqual(view(null, grind()).band, { text: null, tone: "idle" });
});

// Fails if the Full Screen fix, the sell-by time or the inventory ask goes missing, one hides a more
// urgent one, or the ask after a total is read still says it starts the count.
test("one tip under the level row: the problem's fix, then selling, then the inventory", () => {
  assert.equal(view(capturing(), grind()).tip, null);
  assert.equal(view(capturing(), grind({ askForMesos: true })).tip, "Open inventory to start tracking meso rate");
  assert.equal(view(capturing(), grind({ askForMesos: true, mesosRead: true })).tip, "Open inventory to show new meso rate");
  assert.equal(view(capturing(), grind({ askForMesos: true, closeOutBy: 1 })).tip, "Sell at a shop by 4:30 PM");
  const full = view(capturing({ fullScreen: true }), grind({ closeOutBy: 1 }), { fullScreenUnread: true });
  assert.equal(full.band.text, "Can't read Full Screen");
  assert.equal(full.tip, "Try windowed or 1366×768");
});

// Fails if a box shows a number it doesn't have, or a dash where the 5-minute rate is truly 0.
test("each box shows its figure, a 0 rate after five minutes without EXP, or nothing yet", () => {
  const live = view(capturing(), grind({ potCostPerHour: 3_120 }));
  assert.deepEqual(
    [live.recent, live.session, live.gained, live.minutesToLevel, live.loot, live.pots, live.potsHint],
    [43_412, 48_210, 96_420, 174.5, 21_480, 3_120, false],
  );
  // No potion counted where they could be: the pot box asks instead of showing a figure.
  const noPots = view(capturing(), grind({ potCostPerHour: null, potsUncounted: true }));
  assert.deepEqual([noPots.pots, noPots.potsHint], [null, true]);
  const town = view(capturing(), grind({ recentExpPerHour: null, minutesToLevel: null }));
  assert.equal(town.recent, 0);
  assert.equal(town.minutesToLevel, null);
  const fresh = view(capturing(), { expPerHour: null, recentExpPerHour: null, expGained: 0, level: 42, pctHundredths: 6462, minutesToLevel: null, lootPerHour: null });
  assert.deepEqual([fresh.recent, fresh.session, fresh.loot, fresh.gained, fresh.minutesToLevel, fresh.pots], [null, null, null, null, null, null]);
  // Before the panel shares a summary, the level comes from the engine's confirmed reading.
  const early = view(capturing(), null);
  assert.deepEqual([early.level, early.pctHundredths], [42, 6462]);
  assert.deepEqual(view(capturing({ exp: null }), null).level, null);
});

// Fails if a paused or stale card keeps its figures bright.
test("the figures dim when stale or paused", () => {
  assert.equal(view(capturing(), grind()).dim, false);
  assert.equal(view(capturing(), grind(), { stale: true }).dim, true);
  assert.equal(view(capturing(), grind({ paused: true })).dim, true);
});

// Fails if a time to level is wider than its box allows ("99h 59m") or rounds into "1h 60m".
test("time to level fits its box", () => {
  assert.equal(boxMinutes(0.4), "<1 min");
  assert.equal(boxMinutes(23.4), "23 min");
  assert.equal(boxMinutes(59.6), "1h");
  assert.equal(boxMinutes(119.7), "2h");
  assert.equal(boxMinutes(913), "15h 13m");
  assert.equal(boxMinutes(5999), "99h 59m");
  assert.equal(boxMinutes(5999.6), "100h");
  assert.equal(boxMinutes(7425), "123h");
});

// Value: protects=the mini-HUD's time to level is the panel's own, at the session's EXP/hr, and
// stays through a pause or a slow 5 minutes; fails_when=hudSummary works the time out from the
// 5-minute rate again, or blanks it while that rate is null or 0, so the card and the panel give
// different times; why_new=the panel test's mini-HUD scenarios hand the card a HudSummary directly,
// so hudSummary's own mapping never ran in a test; seam=none; no_claim=the tracker's own
// minutesToLevel arithmetic (session-tracker-plugin.test)
test("the card's time to level is the panel's, at the session's rate, through a pause or a slow 5 minutes", () => {
  // 126,276 EXP to go at the session's 48,210/hr: 2h 37m (at the 5-minute 43,412/hr it would be 2h 55m).
  const panel = {
    expPerHour: 48_210,
    recentExpPerHour: 43_412,
    expGained: 96_420,
    level: 42,
    pctHundredths: 6462,
    minutesToLevel: (126_276 / 48_210) * 60,
    expToGo: 126_276,
    expToGoApprox: false,
    activeMs: 7_200_000,
    lootPerHour: 21_480,
    canEnd: true,
    canReset: true,
    closeOutBy: null,
    askForMesos: false,
    paused: false,
    autoPaused: false,
  };
  const card = (summary) => boxMinutes(hudView({ status: capturing(), summary: hudSummary(summary), longDark: false, fullScreenUnread: false, stale: false }).minutesToLevel);
  assert.equal(card(panel), "2h 37m", "the panel's time, not the 5-minute rate's");
  assert.equal(card({ ...panel, recentExpPerHour: null, paused: true, autoPaused: true }), "2h 37m", "a pause keeps it");
  assert.equal(card({ ...panel, recentExpPerHour: 0 }), "2h 37m", "a slow 5 minutes doesn't blank it");
  assert.equal(hudSummary({ ...panel, minutesToLevel: null }).minutesToLevel, null, "unknown stays unknown");
});
