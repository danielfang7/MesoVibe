// The Session bookkeeping's net, in words: what it's called, how it reads and its tone. Kept apart
// from main.ts so a test can read it without a panel; it loads nothing from the SDK at run time
// (only its types), so a test runs it before the SDK is built.
import type { SessionBooks } from "@mesovibe/sdk";

export interface NetCell {
  label: string;
  text: string;
  tone: "gain" | "cost" | "unknown";
  /** Why the figure isn't exact, when it isn't. */
  title?: string;
}

/**
 * The net mesos: "—" while no mesos were read, signed otherwise, and called "Net before potions"
 * while the potions' cost isn't known. When that cost is only a lower bound (some uses may have
 * been potions too), the net is at most what it says, and reads "≤ +49,534" so it never passes
 * for exact. `formatDigits` is the SDK's, from the caller.
 */
export function netCell(books: SessionBooks, formatDigits: (n: number) => string): NetCell {
  const net = books.net;
  const label = books.netAfterPotions || net === null ? "Net mesos" : "Net before potions";
  if (net === null) return { label, text: "—", tone: "unknown" };
  const digits = net === 0 ? "0" : net < 0 ? `−${formatDigits(-net)}` : `+${formatDigits(net)}`;
  const tone = net === 0 ? "unknown" : net < 0 ? "cost" : "gain";
  if (!(books.netAfterPotions && books.potionsAtLeast)) return { label, text: digits, tone };
  return { label, text: `≤ ${digits}`, tone, title: `At most ${digits}: some uses may have been potions too` };
}
