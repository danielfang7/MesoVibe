// The mini-HUD: a small dark forest card over a corner of the game, for when the panel has no room
// beside the game window. A band on top with MesoVibe's name and the reading's status, the level and
// its progress under it (with a tip under that when there's something to do), then six figures from
// the panel's Session Tracker in two rows of three. The hero row has what players compare between
// maps at a glance: EXP/hr over the last 5 minutes, mesos/hr, and the time to level. A quieter row
// has EXP/hr over the session, the session's EXP and pot cost/hr. What each part says is worked out
// in hudview.ts. The host places it, keeps it click-through and never lets it take the keyboard
// (app/src/dock.rs). Every word is a text node, never parsed HTML.
import { formatCompact, formatExpRate, formatPercent } from "@mesovibe/sdk";

import { darkWatch, fullScreenWatch } from "./dark.js";
import { h, replace } from "./dom.js";
import { boxMinutes, hudView } from "./hudview.js";
import type { HudView } from "./hudview.js";
import { connectHud } from "./ipc.js";
import type { HudSummary, Status } from "./ipc.js";
import { applyLook } from "./look.js";
import { fill } from "./plugins.js";

/** After this long without a reading, the numbers dim, as in the session strip. */
const STALE_MS = 15_000;

const root = document.getElementById("hud") as HTMLElement;

interface Hud {
  status: Status | null;
  summary: HudSummary | null;
  lastReadAt: number | null;
  /** The screen has been dark for long: not a map change (dark.ts). */
  longDark: boolean;
  /** Full Screen with no HUD seen for long: maybe a size MesoVibe can't read (dark.ts). */
  fullScreenUnread: boolean;
}

/**
 * One of the six boxes: a muted label over its figure, or a muted dash while it isn't known. A hero
 * box's figure is bigger, and EXP's and mesos' in their colors.
 */
function box(row: "hero" | "quiet", label: string, figure: string | null, color: "exp" | "meso" | null = null): HTMLElement {
  const classes = ["number", "hud-figure", color, figure === null ? "none" : null].filter((c) => c !== null).join(" ");
  return h("div", { class: `hud-box ${row}` }, h("span", { class: "hud-label" }, label), h("span", { class: classes }, figure ?? "—"));
}

/** The pot cost box while no potion is counted: what to do instead of a figure, on two lines. */
function potsHintBox(): HTMLElement {
  return h(
    "div",
    { class: "hud-box quiet" },
    h("span", { class: "hud-label" }, "Potions/hr"),
    h("span", { class: "hud-hint" }, h("span", {}, "Add pet pots"), " ", h("span", {}, "to quick slots")),
  );
}

function levelRow(view: HudView): HTMLElement {
  const pct = view.pctHundredths;
  const progress: Record<string, string> = { role: "progressbar", "aria-label": "Level progress", "aria-valuemin": "0", "aria-valuemax": "100" };
  if (pct !== null) progress["aria-valuenow"] = String(Math.round(pct / 100));
  return h(
    "div",
    { class: "hud-level" },
    h("span", { class: view.level === null ? "number hud-lv none" : "number hud-lv" }, view.level === null ? "Lv —" : `Lv ${view.level}`),
    h("div", { class: "progress", attrs: progress }, fill((pct ?? 0) / 10_000)),
    h("span", { class: pct === null ? "number hud-pct none" : "number hud-pct" }, pct === null ? "—" : formatPercent(pct)),
  );
}

function paint(hud: Hud): void {
  const { status } = hud;
  const stale = hud.lastReadAt !== null && (status?.atMs ?? Date.now()) - hud.lastReadAt > STALE_MS;
  const view = hudView({ status, summary: hud.summary, longDark: hud.longDark, fullScreenUnread: hud.fullScreenUnread, stale });
  // MesoVibe's name always, and beside it the reading's status: "Live" while all is well and the
  // figures are fresh, or what's wrong in its place, always with the dot.
  const band = h(
    "div",
    { class: `hud-band ${view.band.tone}` },
    h("span", { class: "hud-brand" }, h("img", { attrs: { src: "/logo.svg", alt: "", width: "14", height: "14" } }), "MesoVibe"),
    h(
      "span",
      { class: "hud-status" },
      h("span", { class: `dot ${view.band.tone}`, attrs: { "aria-hidden": "true" } }),
      view.band.text !== null
        ? h("span", { class: `hud-note ${view.band.tone}` }, view.band.text)
        : view.band.tone === "live" && h("span", { class: "hud-note hud-live" }, "Live"),
    ),
  );
  const compact = (n: number | null) => (n === null ? null : formatCompact(n));
  // EXP/hr with a lowercase k ("150k"); mesos and pot cost keep their "K".
  const expRate = (n: number | null) => (n === null ? null : formatExpRate(n));
  const grid = h(
    "div",
    { class: "hud-grid" },
    box("hero", "EXP/hr · 5m", expRate(view.recent), "exp"),
    box("hero", "Mesos/hr", compact(view.loot), "meso"),
    box("hero", view.level === null ? "To level up" : `To Lv ${view.level + 1}`, view.minutesToLevel === null ? null : boxMinutes(view.minutesToLevel)),
    h("div", { class: "hud-rule", attrs: { "aria-hidden": "true" } }),
    box("quiet", "Overall", expRate(view.session)),
    box("quiet", "Session", view.gained === null ? null : `+${formatCompact(view.gained)}`),
    view.potsHint ? potsHintBox() : box("quiet", "Potions/hr", compact(view.pots)),
  );
  const tip = view.tip === null ? null : h("p", { class: "hud-tip" }, view.tip);
  const card = h("div", { class: view.dim ? "hud dim" : "hud", attrs: { role: "status", "aria-label": "MesoVibe" } }, band, levelRow(view), tip, grid);
  replace(root, h("div", { class: "hud-frame" }, h("div", { class: "hud-edge" }, card)));
}

async function boot(): Promise<void> {
  const host = await connectHud();
  const hud: Hud = { status: null, summary: null, lastReadAt: null, longDark: false, fullScreenUnread: false };
  const dark = darkWatch();
  const fullScreen = fullScreenWatch();
  paint(hud);
  // The look /look.js started with may be out of date; the app has the player's choice. A change
  // heard while that answer is on its way is newer than the answer, so it wins. The card keeps
  // what it's told for the next time it opens, for a player who never opens the panel.
  let heard = false;
  void host.onLook((look) => {
    heard = true;
    applyLook(look, true);
  });
  void host.look().then((look) => {
    if (!heard) applyLook(look, true);
  });
  void host.onStatus((status) => {
    hud.status = status;
    hud.longDark = dark(status);
    hud.fullScreenUnread = fullScreen(status);
    if (status.exp?.confirmed) hud.lastReadAt = status.atMs;
    paint(hud);
  });
  void host.onSummary((summary) => {
    hud.summary = summary;
    paint(hud);
  });
  hud.summary = await host.latestSummary();
  paint(hud);
}

void boot();
