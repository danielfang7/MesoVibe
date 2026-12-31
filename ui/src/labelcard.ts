// What the price label says of the item the player points at, as rows: its usual Free Market price
// and the week's move, or what sets this copy apart, or what an NPC pays, or that the name is still
// being learned, over who the prices come from. Drawn under the game's tooltip by the app
// (label.ts) and along the bottom of the browser version's pop-out (web/pip.ts). Every word is a
// text node, never parsed HTML.
import { formatDigits } from "@mesovibe/sdk";

import { h } from "./dom.js";
import type { CopyStats, LabelSays } from "./ipc.js";
import { moveOf, priceText } from "./prices.js";

/** The word for a copy the usual price isn't for, in the move's place: players' own "above avg"
 * and "below avg", short enough for the narrowest card beside a five-digit price. */
const COPY_WORDS: Record<Exclude<CopyStats, "plain">, string> = {
  scrolled: "Scrolled",
  above: "Above avg",
  below: "Below avg",
  mixed: "Mixed stats",
};

/** "Nov 23", for old prices' credit row. */
function day(ms: number): string {
  return new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** The label's rows, and whether its figures are muted: old prices, or ones not for this copy. */
export function labelRows(view: LabelSays): { rows: HTMLElement[]; muted: boolean } {
  const old = view.oldSinceMs !== null && view.oldSinceMs !== undefined;
  const priced = view.usual !== null && view.usual !== undefined;
  // An NPC pays the same for any copy, so only a market price needs the word.
  const copy = priced && view.stats && view.stats !== "plain" ? COPY_WORDS[view.stats] : null;
  const rows: HTMLElement[] = [];
  if (view.learning) {
    // While the name's letters are being learned: the same card, saying so.
    rows.push(
      h("div", { class: "label-top label-learning", attrs: { "data-key": "label-learning" } }, view.learning.pick ? "Learning this name" : "Learning item names"),
      h("div", { class: "label-credit", attrs: { "data-key": "label-credit" } }, view.learning.pick ? "Pick it in the Prices tab" : "Point at a few more items"),
    );
  } else if (priced) {
    const move = moveOf(view.change ?? null);
    rows.push(
      h(
        "div",
        { class: "label-top" },
        h("span", { class: "label-price number", attrs: { "data-key": "label-price" } }, priceText(view.usual as number)),
        h("span", { class: "label-unit" }, "usual"),
        // This copy can't be sold: what tradable copies sell for, muted, and the word.
        view.untradable
          ? h("span", { class: "label-move number", attrs: { "data-key": "label-untradable" } }, "Untradable")
          : // Scrolled, or stats off the base: what plain copies sell for, muted, and how this one
            // differs. A scrolled pair of Work Gloves can sell for thousands of times the usual.
            copy
            ? h("span", { class: "label-move number", attrs: { "data-key": "label-copy" } }, copy)
            : // Without a week of prices there's no move to show, and a "—" would read as missing data.
              move.tone !== "none" &&
              h("span", { class: `label-move number move ${move.tone}`, attrs: { "data-key": "label-move" } }, `${move.shown} week`),
      ),
      h("div", { class: "label-credit", attrs: { "data-key": "label-credit" } }, `${view.world ?? ""} · Cozy Markets${old ? ` · from ${day(view.oldSinceMs as number)}` : ""}`),
    );
  } else {
    rows.push(
      h("div", { class: "label-top" }, h("span", { class: "label-price number", attrs: { "data-key": "label-price" } }, `NPC pays ${formatDigits(view.npc ?? 0)}`)),
      h("div", { class: "label-credit", attrs: { "data-key": "label-credit" } }, "No Free Market price"),
    );
  }
  return { rows, muted: old || view.untradable === true || copy !== null };
}
