// How long the pop-out keeps saying a price. The app's label sits under the game's tooltip and goes
// with it; the pop-out is somewhere else on the screen, so the price stays a moment for the player's
// eyes to get there, and doesn't blink off between one item and the next. It says the item's name,
// so it's never taken for another's.
import type { LabelSays } from "../ipc.js";

/** How long a price stays after the player stopped pointing at its item. */
export const LABEL_STAYS_MS = 2_000;

/** Follows what the label says tick by tick (null while the player points at nothing), and answers
 * what the pop-out shows. */
export function labelStays(): (label: LabelSays | null, atMs: number) => LabelSays | null {
  let last: LabelSays | null = null;
  let saidAt = 0;
  return (label, atMs) => {
    if (label !== null) {
      last = label;
      saidAt = atMs;
    } else if (atMs - saidAt >= LABEL_STAYS_MS) last = null;
    return last;
  };
}
