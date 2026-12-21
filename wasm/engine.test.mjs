// Runs the engine built for the browser in Node, through the calls the page's worker makes: ask
// what to copy, copy it into the module's memory, tick. Uses the demo build's synthetic windows
// (invented glyphs, no game pixels). Build first: node scripts/build-wasm.mjs --demo
// Run: node --test "wasm/*.test.mjs"

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Color, demo_planes, demo_size, demo_window, Engine, initSync, panic_message, planes_layout } from "./pkg/mesovibe_wasm.js";

const wasm = initSync({
  module: readFileSync(new URL("./pkg/mesovibe_wasm_bg.wasm", import.meta.url)),
});

/** One tick at `step` of a 1366x768 game window under a 31-pixel title bar, as the worker does. */
function tick(engine, step, hud = true) {
  const [width, height] = demo_size(1366, 768, 31, 1, 1);
  const picture = demo_window(step, hud, 1366, 768, 31, 1, 1);
  const [x, y, w, h] = engine.copy_rect(width, height);
  const at = engine.buffer(w * h * 4);
  // A view made after the call that returned the offset: memory may have grown during it.
  const buffer = new Uint8Array(wasm.memory.buffer, at, w * h * 4);
  for (let row = 0; row < h; row++) {
    const from = ((y + row) * width + x) * 4;
    buffer.set(picture.subarray(from, from + w * 4), row * w * 4);
  }
  assert.ok(engine.set_picture(width, height, x, y, w, h, true, Color.Pixels));
  return { tick: JSON.parse(engine.tick(step * 250, step * 250)), rows: h };
}

/**
 * One tick at `step` of a Retina Mac's window shared as NV12 video, as the worker copies it: the
 * engine says where each plane of the part it wants goes, and the part of each plane is copied
 * there, as `VideoFrame.copyTo` does with that layout.
 */
function planesTick(engine, step) {
  const [width, height] = demo_size(1366, 768, 28, 0, 2);
  const whole = demo_planes(step, true, 1366, 768, 28, 0, 2);
  const [, ...from] = planes_layout("NV12", width, height);
  const [x, y, w, h] = engine.copy_rect(width, height);
  const space = JSON.stringify({ primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false });
  const [at, len, ...to] = engine.planes_buffer("NV12", space, w, h);
  const room = new Uint8Array(wasm.memory.buffer, at, len);
  // Brightness has a byte a pixel; NV12's color two bytes a 2x2 block.
  for (const [plane, rows, across, top, left] of [
    [0, h, w, y, x],
    [1, Math.ceil(h / 2), 2 * Math.ceil(w / 2), y / 2, x],
  ]) {
    const [fromAt, fromStride, toAt, toStride] = [from[2 * plane], from[2 * plane + 1], to[2 * plane], to[2 * plane + 1]];
    for (let row = 0; row < rows; row++) {
      const start = fromAt + (top + row) * fromStride + left;
      room.set(whole.subarray(start, start + across), toAt + row * toStride);
    }
  }
  assert.ok(engine.set_planes(width, height, x, y, w, h, true));
  return { tick: JSON.parse(engine.tick(step * 250, step * 250)), rows: h };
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

// A Retina window shared as video, copied as its planes where the engine says and converted there,
// reads with every game pixel its own color. Fails if the engine's layout and the copy disagree
// on where a plane goes, which misplaces every row.
test("reads a Retina window copied as its video planes with exact colors", () => {
  const engine = new Engine();
  engine.start_share();
  let last;
  let strips = 0;
  for (let step = 0; step < 32; step++) {
    const { tick: t, rows } = planesTick(engine, step);
    assert.equal(t.error, null, JSON.stringify(t));
    strips += rows < 1592 ? 1 : 0;
    last = t;
  }
  assert.deepEqual(last.area, { left: 0, top: 56, scale: 2 });
  assert.equal(last.exact_color, true, JSON.stringify(last));
  assert.equal(last.exp.confirmed, true, JSON.stringify(last));
  assert.ok(strips > 16, `most ticks copied a strip: ${strips}`);
  engine.free();
});
