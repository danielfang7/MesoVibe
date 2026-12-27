// The browser version's share of the game window and its one-reader rule: what the status strip
// says at each step, and which tab reads.

import assert from "node:assert/strict";
import { test } from "node:test";

import { LOCK, takeLock } from "../ui/src/web/lock.ts";
import { Sharing, WAIT_MS, placeOf } from "../ui/src/web/share.ts";

/** A shared window's stream: one track that can report its surface, end, and be stopped. */
function stream(surface = "window") {
  const listeners = new Set();
  const track = {
    stopped: false,
    getSettings: () => ({ displaySurface: surface }),
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
    stop() {
      track.stopped = true;
    },
    end: () => listeners.forEach((listener) => listener()),
  };
  return { track, getVideoTracks: () => [track], getTracks: () => [track] };
}

/** A share flow whose browser list answers with `answers`, in turn. */
function sharing({ answers = [], mac = false, kept = true, supported = true } = {}) {
  const log = [];
  let now = 0;
  const flow = new Sharing({
    place: { mac, browser: "Google Chrome" },
    supported,
    kept,
    ask: async () => {
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    },
    now: () => now,
    shared: (s) => log.push(["shared", s]),
    ended: () => log.push(["ended"]),
    retry: () => log.push(["retry"]),
  });
  const helps = [];
  flow.onHelp((help) => helps.push(help));
  return { flow, log, helps, at: (ms) => (now = ms) };
}

const refused = (message = "Permission denied") => Object.assign(new Error(message), { name: "NotAllowedError" });

// A player who closes the list must land back on the share button, not an error. Fails if a cancel
// reads as a failure, or a Mac player isn't told where to look when the list was empty.
test("closing the browser's list goes back to the share button, with the Mac's steps on a Mac", async () => {
  const { flow, helps } = sharing({ answers: [refused()] });
  assert.deepEqual([helps[0].text, helps[0].title], ["Not sharing", "Pick your MapleStory window"]);
  assert.equal(helps[0].actions[0].key, "share-start");
  await flow.start();
  assert.deepEqual(flow.state, { kind: "idle", cancelled: true });
  assert.equal(flow.help().body.length, 1, "no Mac steps elsewhere");

  const mac = sharing({ answers: [refused()], mac: true });
  await mac.flow.start();
  assert.match(mac.flow.help().body.at(-1), /^No windows in the list\? In System Settings > Privacy & Security > Screen Recording, turn on Google Chrome/);
});

// macOS refusing the browser the screen needs the player to change a setting. Fails if it reads as
// a cancel, or the steps don't name the browser.
test("a Mac that won't let the browser record says how to allow it", async () => {
  const { flow } = sharing({ answers: [refused("Permission denied by system")], mac: true });
  await flow.start();
  const help = flow.help();
  assert.equal(help.title, "Allow screen recording");
  assert.equal(help.tone, "danger");
  assert.match(help.body[0], /turn on Google Chrome, then reopen it\.$/);
});

// The readers need the game window's own pixels. Fails if a screen or tab share is kept running.
test("a screen or a tab is refused and its share stopped", async () => {
  const screen = stream("monitor");
  const { flow, log } = sharing({ answers: [screen] });
  await flow.start();
  assert.deepEqual([flow.help().title, ...flow.help().body], ["Share the game window itself", "Not the whole screen or a tab."]);
  assert.equal(screen.track.stopped, true);
  assert.deepEqual(log, [], "the engine never got it");
});

// Login and character select have no status bar, so a short wait is normal; a long one needs a
// hint. Fails if the strip isn't told when the wait runs out, is told early or on every tick, or
// keeps the hint once the game is found.
test("a share without the status bar for 10 seconds says what to do, and stops saying it once found", async () => {
  const window = stream();
  const { flow, log, helps, at } = sharing({ answers: [window] });
  // What the strip was last told, which is all the panel sees.
  const told = () => helps.at(-1);
  at(1_000);
  await flow.start();
  assert.equal(log[0][0], "shared");
  assert.equal(told(), null, "reading as normal");
  at(1_000 + WAIT_MS - 1);
  flow.status("no_game");
  assert.equal(told(), null);
  at(1_000 + WAIT_MS);
  flow.status("no_game");
  assert.equal(told()?.title, "Log in and enter the game");
  assert.equal(told().actions[0].label, "Share another window");
  const count = helps.length;
  flow.status("no_game");
  assert.equal(helps.length, count, "told once, not every tick");
  flow.status("capturing");
  assert.equal(told(), null);
  at(30_000);
  flow.status("paused");
  assert.equal(told(), null, "a minimized game was found");
  at(30_000 + WAIT_MS);
  flow.status("no_game");
  assert.equal(told()?.title, "Log in and enter the game", "back at the login screen");
});

// Picking another window must replace the share without saying it stopped. Fails if the old
// share's end reaches the engine, or a cancel drops the share that was running.
test("sharing a different window replaces the share; cancelling keeps the one running", async () => {
  const first = stream();
  const second = stream();
  const { flow, log } = sharing({ answers: [first, refused(), second] });
  await flow.start();
  await flow.start();
  assert.equal(flow.state.kind, "sharing", "a cancel keeps the share");
  assert.equal(first.track.stopped, false);
  await flow.start();
  assert.equal(first.track.stopped, true);
  first.track.end();
  assert.deepEqual(log.map(([what]) => what), ["shared", "shared"], "the old share's end isn't the share's end");
  second.track.end();
  assert.equal(log.at(-1)[0], "ended");
  assert.deepEqual([flow.help().text, ...flow.help().body], ["Sharing stopped", "Your session is saved."]);
});

// Fails if reading stopped by errors offers no Retry, or Retry leaves the strip saying it stopped.
test("reading stopped after errors offers Retry, which goes back to reading", async () => {
  const { flow, log } = sharing({ answers: [stream()] });
  await flow.start();
  flow.stopped("Reading stopped after an error.");
  const help = flow.help();
  assert.deepEqual([help.text, ...help.body], ["Reading stopped", "Reading stopped after an error."]);
  help.actions[0].act();
  assert.equal(log.at(-1)[0], "retry");
  assert.equal(flow.state.kind, "sharing");
});

// A private window may keep nothing; the player must know before they lose a session. Fails if the
// note is missing while sharing goes well, when the strip would otherwise say nothing.
test("a browser that keeps nothing says so under the status line", async () => {
  const { flow } = sharing({ answers: [stream()], kept: false });
  assert.match(flow.help().body.at(-1), /won't keep your sessions/);
  await flow.start();
  const help = flow.help();
  assert.equal(help.text, null, "the panel's own status line stays");
  assert.match(help.body[0], /won't keep your sessions/);
});

// Fails if a phone or old browser gets a share button that can't work.
test("a browser that can't share a window says what's needed", () => {
  const { flow } = sharing({ supported: false });
  assert.deepEqual([flow.help().title, ...flow.help().body], ["Open this on a computer", "In Chrome, Edge, Firefox or Safari."]);
  assert.deepEqual(flow.help().actions, []);
});

// The Mac steps name the browser as macOS lists it. Fails if Edge reads as Chrome, or an iPad as a Mac.
test("the browser and the Mac are told apart from the user agent", () => {
  const chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  assert.deepEqual(placeOf(chrome), { mac: true, browser: "Google Chrome" });
  assert.equal(placeOf(`${chrome.replace("Macintosh; Intel Mac OS X 10_15_7", "Windows NT 10.0; Win64; x64")} Edg/131.0.0.0`).browser, "Microsoft Edge");
  assert.deepEqual(placeOf("Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0"), { mac: false, browser: "Firefox" });
  assert.deepEqual(placeOf("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"), { mac: true, browser: "Safari" });
  assert.equal(placeOf("Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1").mac, false);
});

/** A stand-in for `navigator.locks` with one lock, as a browser shares it between tabs. */
function lockManager() {
  let holder = null;
  return {
    request(name, options, callback) {
      assert.equal(name, LOCK);
      return new Promise((resolve, reject) => {
        if (holder !== null && options.ifAvailable) {
          resolve(callback(null));
          return;
        }
        if (holder !== null && options.steal) holder.reject(Object.assign(new Error("stolen"), { name: "AbortError" }));
        holder = { reject };
        Promise.resolve(callback({ name })).then(resolve, reject);
      });
    },
  };
}

// Two tabs saving one session history would overwrite each other. Fails if a second tab reads
// while the first does, or the first keeps reading after the second takes over.
test("one tab reads at a time, and taking over tells the tab that lost it", async () => {
  const locks = lockManager();
  const lost = [];
  assert.equal(await takeLock(locks, false, () => lost.push("first")), true);
  assert.equal(await takeLock(locks, false, () => lost.push("second")), false, "a second tab waits");
  assert.equal(await takeLock(locks, true, () => lost.push("second")), true, "Read here instead");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(lost, ["first"]);
  assert.equal(await takeLock(undefined, false, () => {}), true, "a browser without Web Locks reads");
});
