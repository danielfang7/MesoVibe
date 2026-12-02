// Unit tests for the Session bookkeeping's net (ui/src/books.ts). Run with `pnpm test`.
import assert from "node:assert/strict";
import test from "node:test";

import { netCell } from "../ui/src/books.ts";

/** A session's books, with mesos read and the potions' cost known and exact. */
const books = (over = {}) => ({
  pickedUp: 54_544,
  sold: 8_460,
  counted: 0,
  potions: 13_470,
  potionsAtLeast: false,
  potionsPerHour: 17_300,
  net: 49_534,
  netAfterPotions: true,
  mesosStale: false,
  ...over,
});

// Value: protects=the net never passes for exact when the potions' cost is only a lower bound, and
// reads signed, dashed or "before potions" as the books say; fails_when=the "≤" or its "At most"
// title is dropped, shows on an exact net or one before potions, or a loss loses its minus;
// why_new=the panel's mocks count potions exactly and never draw a lower bound or a loss;
// seam=none (paintBooks draws netCell's words); no_claim=the plugin's arithmetic (pots-plugin)
test("the net reads as at most when the potions' cost is a lower bound, and exact otherwise", () => {
  assert.deepEqual(netCell(books()), { label: "Net mesos", text: "+49,534", tone: "gain" });
  assert.deepEqual(netCell(books({ potionsAtLeast: true })), {
    label: "Net mesos",
    text: "≤ +49,534",
    tone: "gain",
    title: "At most +49,534: some uses may have been potions too",
  });
  assert.deepEqual(netCell(books({ potionsAtLeast: true, net: -4_000 })), {
    label: "Net mesos",
    text: "≤ −4,000",
    tone: "cost",
    title: "At most −4,000: some uses may have been potions too",
  });
  // Before the potions' cost is known the net leaves them out, says so, and is exact as far as it goes.
  assert.deepEqual(netCell(books({ potions: null, netAfterPotions: false, potionsAtLeast: true, net: 63_004 })), {
    label: "Net before potions",
    text: "+63,004",
    tone: "gain",
  });
  assert.deepEqual(netCell(books({ net: -4_000 })), { label: "Net mesos", text: "−4,000", tone: "cost" });
  assert.deepEqual(netCell(books({ net: 0 })), { label: "Net mesos", text: "0", tone: "unknown" });
  assert.deepEqual(netCell(books({ pickedUp: null, sold: null, net: null, netAfterPotions: false })), { label: "Net mesos", text: "—", tone: "unknown" });
});
