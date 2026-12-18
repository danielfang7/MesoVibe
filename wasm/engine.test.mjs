// Runs the engine built for the browser in Node, through the calls the page's worker makes: ask
// what to copy, copy it into the module's memory, tick. Uses the demo build's synthetic windows
// (invented glyphs, no game pixels). Build first: node scripts/build-wasm.mjs --demo
// Run: node --test "wasm/*.test.mjs"

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { demo_size, demo_window, Engine, initSync, panic_message } from "./pkg/mesovibe_wasm.js";

const wasm = initSync({
  module: readFileSync(new URL("./pkg/mesovibe_wasm_bg.wasm", import.meta.url)),
});

/** One tick at `step` of a 1366x768 game window under a 31-pixel title bar, as the worker does. */
function tick(engine, step, hud = true) {
  const [width, height] = demo_size(1366, 768, 31, 1);
  const picture = demo_window(step, hud, 1366, 768, 31, 1);
  const [x, y, w, h] = engine.copy_rect(width, height);
  const at = engine.buffer(w * h * 4);
  // A view made after the call that returned the offset: memory may have grown during it.
  const buffer = new Uint8Array(wasm.memory.buffer, at, w * h * 4);
  for (let row = 0; row < h; row++) {
    const from = ((y + row) * width + x) * 4;
    buffer.set(picture.subarray(from, from + w * 4), row * w * 4);
  }
  assert.ok(engine.set_picture(width, height, x, y, w, h, true));
  return { tick: JSON.parse(engine.tick(step * 250)), rows: h };
}

// The whole pipeline in WebAssembly reads a confirmed EXP, copying only a strip once the game area
// is found. Fails if the module, its JavaScript side or the shared memory don't fit together.
test("reads a confirmed EXP from a shared window's pictures", () => {
  const engine = new Engine();
  engine.start_share();
  let last;
  let strips = 0;
  for (let step = 0; step < 32; step++) {
    const { tick: t, rows } = tick(engine, step);
    assert.equal(t.error, null, JSON.stringify(t));
    strips += rows < 800 ? 1 : 0;
    last = t;
  }
  assert.equal(last.state, "Capturing");
  assert.deepEqual(last.area, { left: 1, top: 31, scale: 1 });
  assert.equal(last.exp.confirmed, true, JSON.stringify(last));
  assert.ok(strips > 16, `most ticks copied a strip: ${strips}`);
  assert.equal(panic_message(), undefined);
  engine.free();
});

// Before the HUD shows (the login screen), the engine waits without an error.
test("waits without an error until the HUD shows", () => {
  const engine = new Engine();
  engine.start_share();
  for (let step = 0; step < 8; step++) {
    const { tick: t, rows } = tick(engine, step, false);
    assert.equal(t.state, "NoGame");
    assert.equal(t.error, null);
    assert.equal(rows, 800, "the whole picture, to look in");
  }
  engine.free();
});
