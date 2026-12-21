// The mini-HUD card: a small dark forest card with the session's figures, drawn in the app's
// mini-HUD window over a corner of the game (hud.ts) and in the browser version's pop-out window
// (web/pip.ts). A band on top with MesoVibe's name and the reading's status, the level and its
// progress under it (with a tip under that when there's something to do), then six figures from
// the panel's Session Tracker in two rows of three. The hero row has what players compare between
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

/** The card for `view`, in its frame. */
function card(view: HudView): HTMLElement {
  // MesoVibe's name always, and beside it the reading's status: "Live" while all is well and the
  // figures are fresh, or what's wrong in its place, always with the dot.
  const band = h(
    "div",
    { class: `hud-band ${view.band.tone}` },
    h("span", { class: "hud-brand" }, h("img", { attrs: { src: `${import.meta.env.BASE_URL}logo.svg`, alt: "", width: "14", height: "14" } }), "MesoVibe"),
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
  const face = h("div", { class: view.dim ? "hud dim" : "hud", attrs: { role: "status", "aria-label": "MesoVibe" } }, band, levelRow(view), tip, grid);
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
