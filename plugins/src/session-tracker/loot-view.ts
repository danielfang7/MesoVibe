/**
 * The notes under the session's mesos: what can't be read right now, and rises held out of the
 * count. The figures themselves are drawn by the panel from the summary's `books` (index.ts).
 *
 * Mesos/hr is mesos picked up over the play time between two totals, never an estimate. What the
 * loot picked up is worth isn't known until it's sold, so Sold waits for a shop to pay. Sales up to
 * 10 minutes after End still count for the session (its close-out, in index.ts).
 */

import { formatCompact } from "@mesovibe/sdk";
import type { Readers, ViewNode } from "@mesovibe/sdk";
import type { CountSource } from "./count-source.js";
import { STALE_MS } from "./loot.js";
import type { Ledger, LootFields } from "./loot.js";
import { potionsProblem } from "./potions-view.js";

/** The action that counts a held rise into Profit, by when it was read. */
export const COUNT_HELD = "count-held:";
/** Held rises listed at most, newest first. */
const SHOWN_HELD = 3;

/** A rate or amount, with U+2212 for a negative one. */
export function signed(n: number): string {
  return n < 0 ? `−${formatCompact(-n)}` : formatCompact(n);
}

/**
 * Whether mesos/hr is old: its last total was read over 15 minutes ago, or a new
 * segment (another character) is waiting for its first total.
 */
export function mesosStale(ledger: Ledger, atMs: number): boolean {
  return ledger.b === null || atMs - ledger.ba > STALE_MS;
}

/**
 * What the player should know about the session's mesos, under their sum: at most one line on
 * something MesoVibe can't read, then any rise held out, with a button to count it. Nothing while
 * all is well.
 */
export function notes(session: LootFields & { expGained: number }, readers: Readers, source: CountSource | null, pots: boolean): ViewNode[] {
  if (session.expGained <= 0) return [];
  const problem = readers.mesos === "unsupported" ? "Mesos can't be read at this game size" : source !== null && pots ? potionsProblem(readers, source) : null;
  return [...(problem === null ? [] : [{ kind: "partial", text: problem } as ViewNode]), ...(session.lg === undefined ? [] : heldLines(session.lg))];
}

/**
 * Each rise held out of Profit, newest first and at most three: a calm line saying why, and a
 * button to count it, stacked so it fits the narrowest panel. Its spoken name says which rise.
 */
export function heldLines(ledger: Ledger): ViewNode[] {
  return [...ledger.ho]
    .reverse()
    .slice(0, SHOWN_HELD)
    .flatMap(([amount, readAt]): ViewNode[] => {
      const rise = formatCompact(amount);
      return [
        { kind: "partial", text: `+${rise} not counted: too big for farming` },
        { kind: "button", label: "Count it", action: `${COUNT_HELD}${readAt}`, style: "secondary", spoken: `Count the ${rise} rise in Profit` },
      ];
    });
}
