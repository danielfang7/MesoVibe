// The browser version's engine worker and its page-side client: the newest-frame slot, and how
// the page recovers from engine errors.

import assert from "node:assert/strict";
import { test } from "node:test";

import { EngineClient, MAX_ERRORS, Recovery, STOPPED, WINDOW_MS } from "../ui/src/web/engine.ts";
import { FrameSlot } from "../ui/src/web/slot.ts";

/** A frame that records whether it was closed. */
const frame = (name) => ({ name, closed: false, close() { this.closed = true; } });

// A frame held open stalls the share, and one closed mid-copy breaks the copy. Fails if a replaced
// frame stays open, or a frame arriving mid-copy closes the one being copied.
test("the slot keeps the newest frame and never closes the one being copied", () => {
  const slot = new FrameSlot();
  const [a, b, c] = [frame("a"), frame("b"), frame("c")];
  slot.put(a);
  slot.put(b);
  assert.equal(a.closed, true, "a replaced frame is closed");
  const taken = slot.take();
  assert.equal(taken, b);
  assert.equal(slot.take(), null, "nothing new since the take");
  slot.put(c);
  assert.equal(b.closed, false, "a frame arriving mid-copy leaves the one being copied");
  slot.clear();
  assert.equal(c.closed, true, "the share's end closes the frame waiting");
});

// A panicked engine starts afresh, but one that keeps failing must stop. Fails if a third error
// within a minute restarts, or an old error still counts.
test("the third engine error within a minute stops reading", () => {
  const recovery = new Recovery();
  assert.equal(recovery.failed(0), "restart");
  assert.equal(recovery.failed(10_000), "restart");
  assert.equal(recovery.failed(20_000), "stop");
  recovery.reset();
  assert.equal(recovery.failed(30_000), "restart");
  assert.equal(recovery.failed(30_000 + WINDOW_MS), "restart", "the first is a minute old");
  assert.equal(MAX_ERRORS, 3);
});

/** A stand-in worker: records what it was sent, and can answer as the engine worker does. */
function fakeWorker() {
  const worker = {
    sent: [],
    terminated: false,
    onmessage: null,
    postMessage(data, transfer = []) {
      worker.sent.push({ data, transfer });
    },
    terminate() {
      worker.terminated = true;
    },
    say(data) {
      worker.onmessage?.({ data });
    },
  };
  return worker;
}

/** A client over stand-in workers, its share's feeds, and what it reported. */
function client() {
  const workers = [];
  const feeds = [];
  const ticks = [];
  const stopped = [];
  let ended = 0;
  let keptReads = 0;
  let now = 0;
  const engine = new EngineClient({
    spawn: () => {
      const worker = fakeWorker();
      workers.push(worker);
      return worker;
    },
    kept: async () => {
      keptReads += 1;
      return { expBar: `shapes ${keptReads}`, mesos: null, names: null };
    },
    feed: () => {
      const feed = { readable: { stream: feeds.length }, stopped: false, stop() { this.stopped = true; } };
      feeds.push(feed);
      return feed;
    },
    onTick: (host) => ticks.push(host),
    onEnded: () => (ended += 1),
    onStopped: (message) => stopped.push(message),
    now: () => now,
  });
  return {
    engine,
    workers,
    feeds,
    ticks,
    stopped,
    ended: () => ended,
    setNow: (at) => (now = at),
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

// After an engine error the page starts a fresh worker from what was kept, and hands it the share
// again through a feed of its own; the third error within a minute stops reading until Retry.
// Fails if a failed engine isn't replaced, starts from stale shapes, keeps the old feed, or
// restarts forever.
test("a failed engine starts afresh from the kept shapes, and the third failure stops until Retry", async () => {
  const c = client();
  await c.engine.start();
  assert.deepEqual(c.workers[0].sent[0].data, { type: "start", kept: { expBar: "shapes 1", mesos: null, names: null } });
  c.engine.shareWindow({});
  const share = c.workers[0].sent[1];
  assert.equal(share.data.type, "share");
  assert.deepEqual(share.transfer, [c.feeds[0].readable], "the stream goes to the worker");

  c.workers[0].say({ type: "tick", host: { status: { state: "capturing" } } });
  assert.equal(c.ticks.length, 1);

  c.workers[0].say({ type: "failed", message: "unreachable" });
  await settle();
  assert.equal(c.workers[0].terminated, true);
  assert.equal(c.feeds[0].stopped, true, "the failed worker's frames stop");
  assert.equal(c.workers.length, 2, "a fresh worker");
  assert.deepEqual(c.workers[1].sent[0].data.kept.expBar, "shapes 2", "started from the shapes kept now");
  assert.equal(c.workers[1].sent[1].data.type, "share", "the live share is handed over again");
  assert.equal(c.workers[1].sent[1].transfer[0], c.feeds[1].readable, "through a feed of its own");

  // The replaced worker's last words don't count.
  c.workers[0].say({ type: "tick", host: {} });
  assert.equal(c.ticks.length, 1);

  c.setNow(10_000);
  c.workers[1].say({ type: "failed", message: "unreachable" });
  await settle();
  c.setNow(20_000);
  c.workers[2].say({ type: "failed", message: "unreachable" });
  await settle();
  assert.equal(c.workers.length, 3, "no fourth worker");
  assert.deepEqual(c.stopped, [STOPPED]);
  assert.equal(c.engine.isStopped, true);

  await c.engine.retry();
  assert.equal(c.workers.length, 4, "Retry starts afresh");
  assert.equal(c.engine.isStopped, false);
  c.setNow(30_000);
  c.workers[3].say({ type: "failed", message: "unreachable" });
  await settle();
  assert.equal(c.workers.length, 5, "earlier errors no longer count");
});

// The share ending is reported once, and Retry without errors asks the engine to look for the
// game again. Fails if the page hears the end twice or Retry starts a needless worker.
test("the share's end is reported once, and Retry asks the running engine to look again", async () => {
  const c = client();
  await c.engine.start();
  c.engine.shareWindow({});
  const { id } = c.workers[0].sent[1].data;
  c.workers[0].say({ type: "ended", id });
  c.workers[0].say({ type: "ended", id });
  assert.equal(c.ended(), 1);
  assert.equal(c.feeds[0].stopped, true);
  await c.engine.retry();
  assert.equal(c.workers.length, 1);
  assert.deepEqual(c.workers[0].sent.at(-1).data, { type: "retry" });
});

// Picking another window stops the old one's frames, and the worker may see them end after the new
// share arrived. Fails if that end is taken for the new share's, which would stop reading it.
test("the end of a replaced share doesn't end the share that replaced it", async () => {
  const c = client();
  await c.engine.start();
  c.engine.shareWindow({});
  c.engine.shareWindow({});
  const [first, second] = [c.workers[0].sent[1].data.id, c.workers[0].sent[2].data.id];
  assert.notEqual(first, second);
  assert.equal(c.feeds[0].stopped, true, "the old share's frames stop");
  c.workers[0].say({ type: "ended", id: first });
  assert.equal(c.ended(), 0);
  assert.equal(c.feeds[1].stopped, false, "the new share keeps its frames");
  c.workers[0].say({ type: "ended", id: second });
  assert.equal(c.ended(), 1);
});

// The panel asks for the chat read so far when it opens. Fails if the answer never comes, or
// comes from a worker that failed meanwhile.
test("chat history comes from the running engine", async () => {
  const c = client();
  assert.deepEqual(await c.engine.chatHistory(), [], "none before an engine runs");
  await c.engine.start();
  const asked = c.engine.chatHistory();
  assert.deepEqual(c.workers[0].sent.at(-1).data, { type: "history" });
  c.workers[0].say({ type: "history", lines: [{ id: 1 }] });
  assert.deepEqual(await asked, [{ id: 1 }]);
  const lost = c.engine.chatHistory();
  c.workers[0].say({ type: "failed", message: "unreachable" });
  assert.deepEqual(await lost, []);
});

// "What MesoVibe sees" stays open across an engine error. Fails if a fresh worker isn't told the
// view is open, so its picture would stop until the player left and came back.
test("a fresh engine is told What MesoVibe sees is open", async () => {
  const c = client();
  await c.engine.start();
  c.engine.watch(true);
  assert.deepEqual(c.workers[0].sent.at(-1).data, { type: "watch", on: true });
  c.workers[0].say({ type: "failed", message: "unreachable" });
  await settle();
  assert.ok(c.workers[1].sent.some(({ data }) => data.type === "watch" && data.on === true), "told again");
  c.engine.watch(false);
  c.workers[1].say({ type: "failed", message: "unreachable" });
  await settle();
  assert.ok(!c.workers[2].sent.some(({ data }) => data.type === "watch"), "not once it's left");
});
