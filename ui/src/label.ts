// The price label: the Free Market price of the item the player points at, flush under the
// game's own tooltip and as wide as it; or, while the name's letters are still being learned, a
// card saying so. The host reads the tooltip, looks the price up and places the window; this page
// only draws what it's told (app/src/label.rs), in the rows labelcard.ts makes. It's click-through
// and never takes the keyboard, and is never announced: the Prices tab is the accessible way in.
import { h, replace } from "./dom.js";
import { connectLabel } from "./ipc.js";
import type { LabelShown } from "./ipc.js";
import { labelRows } from "./labelcard.js";

const root = document.getElementById("label") as HTMLElement;

function card(view: LabelShown): HTMLElement {
  const { rows, muted } = labelRows(view);
  const frame = h("div", { class: `label-frame${muted ? " stale" : ""}` }, h("div", { class: "label-edge" }, h("div", { class: "label-card" }, ...rows)));
  // Through the style properties: the app's security policy drops a style attribute, which left the
  // card as narrow as its text and off the tooltip's left edge.
  frame.style.left = `${view.cardLeft}px`;
  frame.style.width = `${view.cardWidth}px`;
  return frame;
}

void (async () => {
  const host = await connectLabel();
  await host.onView((view) => replace(root, card(view)));
})();
