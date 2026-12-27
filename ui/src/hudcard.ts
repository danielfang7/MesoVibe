// The mini-HUD card: a small dark forest card with the session's figures, drawn in the app's
// mini-HUD window over a corner of the game (hud.ts) and in the browser version's pop-out window
// (web/pip.ts). The level and its progress, with a live dot (a band over it says what's up when
// something is, and a tip under it what to do), then six figures from the panel's Session Tracker in
// two rows of three, once one is known. The hero row has what players compare between
// maps at a glance: EXP/hr over the last 5 minutes, mesos/hr, and the time to level. A quieter row
// has EXP/hr over the session, the session's EXP and pot cost/hr. What each part says is worked out
// in hudview.ts. Every word is a text node, never parsed HTML.
import { formatCompact, formatExpRate, formatPercent } from "@mesovibe/sdk";

import { darkWatch, fullScreenWatch } from "./dark.js";
import { h, replace } from "./dom.js";
import { boxMinutes, hudView } from "./hudview.js";
import type { HudView } from "./hudview.js";
import type { HudSummary, Status } from "./ipc.js";
import { fill } from "./plugins.js";

/** After this long without a reading, the numbers dim, as in the session strip. */
const STALE_MS = 15_000;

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

function levelRow(view: HudView, dot: HTMLElement | null): HTMLElement {
  const pct = view.pctHundredths;
  const progress: Record<string, string> = { role: "progressbar", "aria-label": "Level progress", "aria-valuemin": "0", "aria-valuemax": "100" };
  if (pct !== null) progress["aria-valuenow"] = String(Math.round(pct / 100));
  return h(
    "div",
    { class: "hud-level" },
    dot,
    h("span", { class: view.level === null ? "number hud-lv none" : "number hud-lv" }, view.level === null ? "Lv —" : `Lv ${view.level}`),
    h("div", { class: "progress", attrs: progress }, fill((pct ?? 0) / 10_000)),
    h("span", { class: pct === null ? "number hud-pct none" : "number hud-pct" }, pct === null ? "—" : formatPercent(pct)),
  );
}

/** The card for `view`, in its frame. */
function card(view: HudView): HTMLElement {
  const dot = h("span", { class: `dot ${view.band.tone}`, attrs: { "aria-hidden": "true" } });
  // While all is well the dot sits by the level and nothing else is said; else a band says what's up.
  const well = view.band.text === null;
  const band = well ? null : h("div", { class: `hud-band ${view.band.tone}` }, dot, h("span", { class: `hud-note ${view.band.tone}` }, view.band.text));
  const compact = (n: number | null) => (n === null ? null : formatCompact(n));
  // EXP/hr with a lowercase k ("150k"); mesos and pot cost keep their "K".
  const expRate = (n: number | null) => (n === null ? null : formatExpRate(n));
  const grid = h(
    "div",
    { class: "hud-grid" },
    box("hero", "EXP/hr", expRate(view.recent), "exp"),
    box("hero", "Mesos/hr", compact(view.loot), "meso"),
    box("hero", view.level === null ? "To level up" : `To Lv ${view.level + 1}`, view.minutesToLevel === null ? null : boxMinutes(view.minutesToLevel)),
    h("div", { class: "hud-rule", attrs: { "aria-hidden": "true" } }),
    box("quiet", "Overall/hr", expRate(view.session)),
    box("quiet", "EXP gained", view.gained === null ? null : `+${formatCompact(view.gained)}`),
    view.potsHint ? potsHintBox() : box("quiet", "Potions/hr", compact(view.pots)),
  );
  // Before there's a figure to show, the card is only its words and the level: no row of dashes.
  const known = [view.recent, view.session, view.loot, view.pots, view.gained].some((n) => n !== null);
  const tip = view.tip === null ? null : h("p", { class: "hud-tip" }, view.tip);
  const face = h("div", { class: view.dim ? "hud dim" : "hud", attrs: { role: "status", "aria-label": "MesoVibe" } }, band, view.level === null && !well ? null : levelRow(view, well ? dot : null), tip, known ? grid : null);
  return h("div", { class: "hud-frame" }, h("div", { class: "hud-edge" }, face));
}

/**
 * The card and what it's told: each status from the engine and each summary from the panel. It
 * draws into `root` while it has one, and keeps following the status without one, so a card that
 * opens later knows whether the screen has been dark for long.
 */
export class HudCard {
  private status: Status | null = null;
  private summary: HudSummary | null = null;
  private lastReadAt: number | null = null;
  /** The screen has been dark for long: not a map change (dark.ts). */
  private longDark = false;
  /** Full Screen with no HUD seen for long: maybe a size MesoVibe can't read (dark.ts). */
  private fullScreenUnread = false;
  private readonly dark = darkWatch();
  private readonly fullScreen = fullScreenWatch();
  private root: HTMLElement | null = null;

  /** Draws the card into `root` from now on, or into nothing. */
  mount(root: HTMLElement | null): void {
    this.root = root;
    this.paint();
  }

  heardStatus(status: Status): void {
    this.status = status;
    this.longDark = this.dark(status);
    this.fullScreenUnread = this.fullScreen(status);
    if (status.exp?.confirmed) this.lastReadAt = status.atMs;
    this.paint();
  }

  heardSummary(summary: HudSummary | null): void {
    this.summary = summary;
    this.paint();
  }

  paint(): void {
    if (this.root === null) return;
    const { status } = this;
    const stale = this.lastReadAt !== null && (status?.atMs ?? Date.now()) - this.lastReadAt > STALE_MS;
    const view = hudView({ status, summary: this.summary, longDark: this.longDark, fullScreenUnread: this.fullScreenUnread, stale });
    replace(this.root, card(view));
  }
}
