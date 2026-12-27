/** What's said about potions beside their figures: why they aren't being counted, and their cost over every session. */

import type { Readers } from "@mesovibe/sdk";
import type { CountSource } from "./count-source.js";
import type { Catalog, LootFields } from "./loot.js";
import { costAtLeast, pastPotTotals, potTotals } from "./pot-cost.js";

/** Why potions aren't being counted right now, in a few words, or null while they are or will be soon. */
export function potionsProblem(readers: Readers, source: CountSource): string | null {
  if (readers.hpMp === "covered" || readers.hpMp === "not_found") return "Potions not counted: can't see HP and MP";
  if (source.readsSlots !== true) return null;
  if (readers.slots === "not_found") return "Potions not counted: can't see your quick slots";
  if (readers.slots === "unsupported") return "Potions can't be counted at this game size";
  return null;
}

/**
 * What potions cost over the sessions that counted them (sessions from before potions were counted
 * have none), and whether that's a lower bound, as maybe uses make it; null when none counted.
 */
export function allTimePotCost(sessions: LootFields[], catalog: Catalog, running: LootFields | null): { cost: number; atLeast: boolean } | null {
  const counted = sessions
    .map((s) => (s === running ? potTotals(s, catalog) : pastPotTotals(s, catalog)))
    .filter((totals) => totals.readMs > 0);
  if (counted.length === 0) return null;
  return {
    cost: counted.reduce((sum, totals) => sum + totals.cost, 0),
    atLeast: counted.some((totals) => costAtLeast(totals)),
  };
}
