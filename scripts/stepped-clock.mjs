// A stepped clock for pages driven through browser.mjs: scripts/site-pictures.mjs uses it to draw
// the same session every run, and scripts/panel.test.mjs to play minutes of a session in a moment.

/**
 * Runs in each page before its own code: a clock that stands still until the script steps it, and
 * a Math.random that rolls the same numbers every run, so the stand-in plays the same session.
 * Timers due now still run, so the page draws as usual; a timer due later waits for
 * `window.__clock.advance(ms)`, which runs every timer due in that time in order, each in a task of
 * its own, so the page and its plugin's worker see the same steps as in real time.
 */
export function steppedClock(start, seed) {
  const RealDate = Date;
  const realTimeout = window.setTimeout.bind(window);
  /** Lets the page's other work run before the next timer, as between two real timers. */
  const yieldTask = () =>
    new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        port1.close();
        resolve();
      };
      port2.postMessage(null);
    });

  let now = start;
  let order = 0;
  let nextId = 1;
  const timers = new Map();
  /** The timer to run next: the earliest, and of those due together, the one set first. */
  const next = () => {
    let first = null;
    for (const entry of timers) {
      if (first === null || entry[1].at < first[1].at || (entry[1].at === first[1].at && entry[1].order < first[1].order)) first = entry;
    }
    return first;
  };
  const run = ([id, timer]) => {
    if (timer.every === null) timers.delete(id);
    else {
      timer.at += timer.every;
      timer.order = order++;
    }
    try {
      if (typeof timer.callback === "function") timer.callback(...timer.args);
    } catch (error) {
      reportError(error);
    }
  };
  let busy = false;
  /** Runs the timers already due, as a real clock would at once. */
  const wake = () => {
    if (busy) return;
    const first = next();
    if (first === null || first[1].at > now) return;
    busy = true;
    realTimeout(async () => {
      for (let due = next(); due !== null && due[1].at <= now; due = next()) {
        run(due);
        await yieldTask();
      }
      busy = false;
    }, 0);
  };
  const add = (callback, ms, args, repeat) => {
    const delay = Math.max(0, Number(ms) || 0);
    const id = nextId++;
    timers.set(id, { callback, args, at: now + delay, every: repeat ? Math.max(1, delay) : null, order: order++ });
    wake();
    return id;
  };
  window.setTimeout = (callback, ms, ...args) => add(callback, ms, args, false);
  window.setInterval = (callback, ms, ...args) => add(callback, ms, args, true);
  window.clearTimeout = window.clearInterval = (id) => timers.delete(id);

  class SteppedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(now);
      else super(...args);
    }
    static now() {
      return now;
    }
  }
  window.Date = SteppedDate;
  performance.now = () => now - start;

  // mulberry32: small, and the same sequence from the same seed everywhere.
  let state = seed >>> 0;
  Math.random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };

  window.__clock = {
    async advance(ms) {
      while (busy) await yieldTask();
      busy = true;
      const end = now + ms;
      for (let due = next(); due !== null && due[1].at <= end; due = next()) {
        now = Math.max(now, due[1].at);
        run(due);
        await yieldTask();
      }
      now = end;
      busy = false;
      wake();
      return now - start;
    },
  };
}

/** The script to hand `browser.open(url, { init })`: the clock from `start`, Math.random from `seed`. */
export function clockScript(start, seed) {
  return `(${steppedClock})(${start}, ${seed});`;
}
