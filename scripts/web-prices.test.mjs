// Free Market prices in the browser: the download schedule, the same as the app's, and what a
// download does with each answer from the price service.

import assert from "node:assert/strict";
import { test } from "node:test";

import { PriceDownloads, nextDownload } from "../ui/src/web/prices.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** 2026-11-25T00:00:00Z. */
const DAY_START = 1_795_564_800_000;
const at = (h, m) => DAY_START + h * HOUR + m * MINUTE;

// Every browser and app asking at once after each Cozy update would load the service; asking more
// often than hourly gains nothing. Fails if the browser's schedule drifts from the app's.
test("downloads follow Cozy's updates, as the app's do, and never come within an hour", () => {
  assert.equal(nextDownload(at(5, 0), true, true, 0), at(6, 30));
  assert.equal(nextDownload(at(5, 0), true, true, 7 * MINUTE), at(6, 37));
  assert.equal(nextDownload(at(6, 5), true, true, 0), at(7, 5), "06:30 is too soon after 06:05");
  assert.equal(nextDownload(at(6, 34), true, true, 0), at(12, 30));
  assert.equal(nextDownload(at(18, 40), true, true, 0), DAY_START + 24 * HOUR + 30 * MINUTE);
  assert.equal(nextDownload(at(6, 34), false, true, 0), at(12, 30), "offline with a copy: the next slot");
  assert.equal(nextDownload(at(6, 40), false, false, 0), at(7, 40), "no copy at all: an hour later");
});

/** Downloads over a stand-in service and engine, with what they told the panel. */
function downloads({ kept = null, answers = [], reads = () => ({ updated: { windia: "w", zenith: "z" } }) } = {}) {
  const statuses = [];
  const saved = [];
  const sent = [];
  const prices = new PriceDownloads({
    fetch: async (etag) => {
      sent.push(etag);
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    },
    load: async () => kept,
    save: async (text, etag) => void saved.push({ text, etag }),
    read: async (text) => reads(text),
    now: () => at(6, 0),
    wait: () => {},
    spread: () => 0,
    onStatus: (status) => statuses.push(status),
  });
  return { prices, statuses, saved, sent };
}

// The copy kept shows prices at once on the next visit, and its ETag makes an unchanged file cost
// nothing. Fails if the copy isn't read, or the ETag isn't sent.
test("the copy kept is read at the start, and its ETag sent with the next download", async () => {
  const d = downloads({ kept: { text: "kept file", etag: '"a"' }, answers: [{ status: 304, etag: '"a"', text: null }] });
  await d.prices.start();
  assert.deepEqual(d.prices.status.updated, { windia: "w", zenith: "z" });
  assert.equal(await d.prices.download(), true);
  assert.deepEqual(d.sent, ['"a"']);
  assert.equal(d.prices.status.failed, false);
  assert.equal(d.prices.status.checkedAtMs, at(6, 0));
  assert.deepEqual(d.saved, [], "an unchanged file isn't kept again");
});

// Fails if a new file isn't kept for the next visit, or the panel isn't told it's downloading.
test("a new file is read, kept with its ETag, and the panel told", async () => {
  const d = downloads({ answers: [{ status: 200, etag: '"b"', text: "new file" }, { status: 304, etag: '"b"', text: null }] });
  await d.prices.start();
  assert.equal(await d.prices.download(), true);
  assert.deepEqual(d.saved, [{ text: "new file", etag: '"b"' }]);
  assert.equal(d.statuses.some((s) => s.downloading), true);
  assert.equal(d.prices.status.downloading, false);
  await d.prices.download();
  assert.deepEqual(d.sent, [null, '"b"']);
});

// A copy that can't be read, a file this build can't read, or a service that can't be reached
// must never leave the Prices tab without the prices it had. Fails if a bad copy's ETag is sent
// (the service would answer "not modified" and the file never come again), or a bad file is kept.
test("files that can't be read are never kept, and failures keep the copy that works", async () => {
  const d = downloads({
    kept: { text: "broken copy", etag: '"old"' },
    answers: [{ status: 200, etag: '"c"', text: "format 9" }, new Error("offline"), { status: 503, etag: null, text: null }],
    reads: (text) => (text === "good" ? { updated: { windia: "w", zenith: "z" } } : { error: "can't read it" }),
  });
  await d.prices.start();
  assert.equal(d.prices.status.updated, null);
  assert.equal(await d.prices.download(), false);
  assert.deepEqual(d.sent, [null], "the broken copy's ETag isn't sent");
  assert.deepEqual(d.saved, []);
  assert.equal(d.prices.status.failed, true);
  assert.equal(await d.prices.download(), false, "offline");
  assert.equal(await d.prices.download(), false, "the service has no prices");
  assert.equal(d.prices.status.downloading, false);
});
