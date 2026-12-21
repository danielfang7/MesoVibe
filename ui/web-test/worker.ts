// The test page's engine worker: keeps the newest frame of the share, and every 250 ms copies the
// part of it the engine asks for into WebAssembly memory and ticks the engine, as the app's engine
// thread does with its own capture. A frame held as video (NV12, I420) is copied as its planes and
// converted by the engine, each pixel taking its own 2x2 block's color; the browser's own
// conversion may blend neighboring blocks' colors (Chrome does on a Mac). It measures what deciding
// on a browser version needs: how frames copy, whether the engine reads their colors as exact, how
// many ticks get a new frame, how long copying and reading take, and how soon the game area is
// found. With a folder chosen, it also records a frame a second as a run the replay tools read
// (meta.json, numbered PNGs, frames.jsonl). Recordings show other players' names: keep them out of
// the repo.

import init, * as mesovibe from "../../wasm/pkg/mesovibe_wasm.js";
import type { FromWorker, Spread, Stats, TickReport, ToWorker } from "./messages";

const TICK_MS = 250;
const IDLE_TICK_MS = 2_000;
const RECORD_EVERY_MS = 1_000;

const post = (data: FromWorker) => self.postMessage(data);

/** The demo build's synthetic windows, when the module has them. */
const demo = mesovibe as unknown as {
  demo_planes?: (step: number, hud: boolean, w: number, h: number, title: number, border: number, scale: number) => Uint8Array;
  demo_size?: (w: number, h: number, title: number, border: number, scale: number) => Uint32Array;
};

type Method = "planes" | "copyTo" | "canvas";
type Rect = { x: number; y: number; width: number; height: number };

let memory: WebAssembly.Memory;
let engine: mesovibe.Engine;
/** Whether copyTo honours `format: "BGRA"`, converting any frame to it. */
let converts = false;

/** The newest frame, not yet ticked on: the reader replaces it (closing the old one) as frames come. */
let newest: VideoFrame | null = null;
let arrived = 0;
let used = 0;

let method: Method = "planes";
let sharing = false;
/** Where the share's frames come from: its track, the page's video element (a fallback), or the demo. */
let from: "stream" | "frames" | "demo" = "stream";
let reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
let demoTimer: number | undefined;
let demoStep = 0;

let shareStarted = 0;
let locatedAfterMs: number | null = null;
let size: string | null = null;
let sizeChangedAt: number | null = null;
let relocatedAfterMs: number | null = null;
let frame: Stats["frame"] = null;
let conversion: string | null = null;
let lastTick: TickReport | null = null;
const history: { at: number; fresh: boolean; copyMs: number | null; tickMs: number }[] = [];

let canvas: OffscreenCanvas | null = null;

let recording: {
  run: FileSystemDirectoryHandle;
  name: string;
  started: number;
  saved: number;
  lines: string[];
  lastAt: number;
  /** The picture size and game area meta.json describes, once written: every frame must match it. */
  shape: string | null;
} | null = null;

/** A panic stopped the engine: it can't be used again until the page reloads. */
let dead = false;
/** A copy into the engine's memory is under way. */
let copying = false;

/** Settles when nothing is copying into the engine's memory, which a call into the engine may move. */
let quiet: Promise<void> = Promise.resolve();

const ready = (async () => {
  memory = (await init()).memory;
  engine = new mesovibe.Engine();
  converts = await copyToConverts();
})();

async function copyToConverts(): Promise<boolean> {
  try {
    const probe = new VideoFrame(new Uint8Array([10, 20, 30, 255]), { format: "RGBA", codedWidth: 1, codedHeight: 1, timestamp: 0 });
    const out = new Uint8Array(4);
    await probe.copyTo(out, { format: "BGRA", colorSpace: "srgb" } as VideoFrameCopyToOptions);
    probe.close();
    return out[0] === 30 && out[1] === 20 && out[2] === 10;
  } catch {
    return false;
  }
}

function keep(next: VideoFrame) {
  newest?.close();
  newest = next;
  arrived += 1;
}

async function read(readable: ReadableStream<VideoFrame>) {
  reader = readable.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      keep(value);
    }
  } catch {
    // The share ended.
  } finally {
    await finish();
  }
}

async function finish() {
  if (!sharing) return;
  sharing = false;
  stopDemo();
  newest?.close();
  newest = null;
  await quiet;
  engine.end_share();
  post({ type: "ended" });
}

function stopDemo() {
  clearInterval(demoTimer);
  demoTimer = undefined;
}

/** The demo shares a Retina Mac's window as Chrome does: doubled under a 28-point title bar, as NV12 video. */
function demoFrame() {
  // Making a demo picture allocates in the engine's memory, which may move it under a copy.
  if (!demo.demo_planes || !demo.demo_size || copying) return;
  const [width, height] = [...demo.demo_size(1366, 768, 28, 0, 2)] as [number, number];
  // A new EXP every two seconds, so the digits get confirmed as the bar moves.
  const bytes = demo.demo_planes(Math.floor(demoStep / 8), true, 1366, 768, 28, 0, 2);
  demoStep += 1;
  const colorSpace = { matrix: "bt709", primaries: "bt709", transfer: "bt709", fullRange: false } as VideoColorSpaceInit;
  keep(new VideoFrame(bytes, { format: "NV12", codedWidth: width, codedHeight: height, timestamp: performance.now() * 1000, colorSpace }));
}

self.addEventListener("message", async ({ data }: MessageEvent<ToWorker>) => {
  await ready;
  switch (data.type) {
    case "start": {
      if (dead) {
        post({ type: "problem", message: "The engine stopped earlier. Reload the page." });
        post({ type: "ended" });
        break;
      }
      await quiet;
      engine.start_share();
      sharing = true;
      from = data.source;
      shareStarted = performance.now();
      locatedAfterMs = relocatedAfterMs = sizeChangedAt = null;
      size = null;
      arrived = used = 0;
      wake();
      if (data.source === "stream") void read(data.readable);
      if (data.source === "demo") {
        if (!demo.demo_planes) {
          post({ type: "problem", message: "This build has no demo. Build it with: node scripts/build-wasm.mjs --demo" });
          sharing = false;
          post({ type: "ended" });
        } else {
          demoTimer = setInterval(demoFrame, TICK_MS) as unknown as number;
        }
      }
      break;
    }
    case "frame":
      if (sharing) keep(data.frame);
      else data.frame.close();
      break;
    case "end":
      await reader?.cancel().catch(() => {});
      reader = null;
      await finish();
      break;
    case "method":
      method = data.method;
      break;
    case "record":
      try {
        recording = data.folder ? await startRun(data.folder, data.label) : null;
      } catch (error) {
        recording = null;
        post({ type: "problem", message: `Recording couldn't start: ${error}` });
      }
      break;
  }
});

/** `rect` of `source`'s visible area, in the frame's coded pixels, as `copyTo` takes it. */
function coded(source: VideoFrame, rect: Rect): Rect {
  const visible = source.visibleRect!;
  return { x: visible.x + rect.x, y: visible.y + rect.y, width: rect.width, height: rect.height };
}

/** `copyTo`'s plane layout from the engine's `[offset, stride, offset, stride, ...]`. */
function layoutOf(places: number[]): PlaneLayout[] {
  const layout: PlaneLayout[] = [];
  for (let i = 0; i + 1 < places.length; i += 2) layout.push({ offset: places[i]!, stride: places[i + 1]! });
  return layout;
}

/** Whether the frame holds red, green and blue: every pixel its own color. */
const ownColors = (format: string | null) => format !== null && /^(BGR|RGB)[AX]$/.test(format);

/** A frame's color space as the engine takes it: `VideoColorSpace.toJSON()`, as JSON. */
const spaceOf = (source: VideoFrame) => JSON.stringify(source.colorSpace.toJSON());

/** A frame's color space, for the page. */
function spaceText(source: VideoFrame): string {
  const { matrix, primaries, transfer, fullRange } = source.colorSpace;
  const range = fullRange === null ? "unknown range" : fullRange ? "full range" : "video range";
  return `${matrix} matrix, ${primaries} primaries, ${transfer} transfer, ${range}`;
}

/**
 * Copies `rect` of a `width` x `height` frame into the engine and hands it over: as the frame's
 * own planes when it's video the engine converts (and the copy method is planes), else as BGRA.
 * Says how, whether the engine took it, and whether the planes were used.
 */
async function toEngine(source: VideoFrame, rect: Rect, width: number, height: number): Promise<{ how: string; taken: boolean; planes: boolean }> {
  let refused = "";
  // A copy of 4:2:0 video starts at even coordinates of the coded frame; the engine's rect does.
  const even = source.visibleRect!.x % 2 === 0 && source.visibleRect!.y % 2 === 0;
  if (method === "planes" && !even) refused = "the frame's visible area starts at odd coordinates; ";
  if (method === "planes" && even) {
    const plan = [...engine.planes_buffer(source.format ?? "", spaceOf(source), rect.width, rect.height)];
    if (plan.length > 0) {
      const [at, len, ...places] = plan as [number, number, ...number[]];
      try {
        await source.copyTo(new Uint8Array(memory.buffer, at, len), { rect: coded(source, rect), layout: layoutOf(places) });
        const taken = engine.set_planes(width, height, rect.x, rect.y, rect.width, rect.height, true);
        return { how: `the engine converts ${source.format} (${spaceText(source)}) itself`, taken, planes: true };
      } catch (error) {
        // Measured, not hidden: the page says the planes were refused and what took over.
        refused = `copyTo refused ${source.format}'s planes (${error}); `;
      }
    } else if (!ownColors(source.format)) {
      refused = `the engine doesn't convert ${source.format} (${spaceText(source)}); `;
    }
  }
  const len = rect.width * rect.height * 4;
  const at = engine.buffer(len);
  const how = refused + (await copy(source, rect, new Uint8Array(memory.buffer, at, len)));
  // Only a frame straight from the share's track is trusted to hold each pixel's own color: one the
  // page drew from a video element may hold color blended from video in the same format.
  const color = from !== "frames" && ownColors(source.format) ? mesovibe.Color.Pixels : mesovibe.Color.Blended;
  return { how, taken: engine.set_picture(width, height, rect.x, rect.y, rect.width, rect.height, true, color), planes: false };
}

/**
 * The whole frame as BGRA, for a recording: converted from its planes when the engine's copy was,
 * and says whether it was. A frame whose planes wouldn't copy whole is converted by the browser.
 */
async function wholePicture(source: VideoFrame, width: number, height: number, planes: boolean): Promise<{ bytes: Uint8Array; planes: boolean }> {
  const whole = { x: 0, y: 0, width, height };
  const plan = planes ? [...mesovibe.planes_layout(source.format ?? "", width, height)] : [];
  if (plan.length > 0) {
    const [len, ...places] = plan as [number, ...number[]];
    const bytes = new Uint8Array(len);
    try {
      await source.copyTo(bytes, { rect: coded(source, whole), layout: layoutOf(places) });
      const bgra = mesovibe.planes_to_bgra(source.format ?? "", spaceOf(source), width, height, bytes);
      if (bgra) return { bytes: bgra, planes: true };
    } catch {
      // The whole frame's planes wouldn't copy; record it as BGRA instead.
    }
  }
  const bytes = new Uint8Array(width * height * 4);
  await copy(source, whole, bytes);
  return { bytes, planes: false };
}

/** Copies `rect` of `source` (in its visible area's pixels) into `out` as BGRA. Says how. */
async function copy(source: VideoFrame, rect: Rect, out: Uint8Array): Promise<string> {
  const native = source.format;
  const layout = [{ offset: 0, stride: rect.width * 4 }];
  let refused = "";
  if (method !== "canvas") {
    try {
      if (converts) {
        await source.copyTo(out, { rect: coded(source, rect), layout, format: "BGRA", colorSpace: "srgb" } as VideoFrameCopyToOptions);
        return "copyTo converts to BGRA in sRGB";
      }
      if (native === "BGRA" || native === "BGRX" || native === "RGBA" || native === "RGBX") {
        await source.copyTo(out, { rect: coded(source, rect), layout });
        for (let i = 0; i < out.length; i += 4) {
          if (native.startsWith("RGB")) [out[i], out[i + 2]] = [out[i + 2]!, out[i]!];
          if (native.endsWith("X")) out[i + 3] = 255;
        }
        return `copyTo can't convert; copied ${native} as it is`;
      }
    } catch (error) {
      // Measured, not hidden: the page says copyTo refused and what took over.
      refused = `copyTo refused ${native} (${error}); `;
    }
  }
  if (canvas === null || canvas.width !== rect.width || canvas.height !== rect.height) canvas = new OffscreenCanvas(rect.width, rect.height);
  const context = canvas.getContext("2d", { colorSpace: "srgb", willReadFrequently: true })!;
  context.drawImage(source, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
  const rgba = context.getImageData(0, 0, rect.width, rect.height, { colorSpace: "srgb" }).data;
  for (let i = 0; i < rgba.length; i += 4) {
    out[i] = rgba[i + 2]!;
    out[i + 1] = rgba[i + 1]!;
    out[i + 2] = rgba[i]!;
    out[i + 3] = rgba[i + 3]!;
  }
  if (refused) return `${refused}drawn on a canvas`;
  return method === "canvas" ? "drawn on a canvas" : `copyTo can't convert ${native}; drawn on a canvas`;
}

async function tick() {
  const now = performance.now();
  let fresh = false;
  let copyMs: number | null = null;
  let save: { bytes: Uint8Array; width: number; height: number; blended: boolean } | null = null;
  if (sharing && newest !== null && arrived !== used) {
    // Out of the slot first, so the reader never closes it while it's being copied.
    const source = newest;
    newest = null;
    used = arrived;
    const visible = source.visibleRect!;
    const [width, height] = [visible.width, visible.height];
    frame = { format: source.format, width, height, colorSpace: source.colorSpace?.toJSON?.() ?? null };
    const key = `${width}x${height}`;
    if (size !== null && key !== size) sizeChangedAt = now;
    size = key;
    const [x, y, w, h] = [...engine.copy_rect(width, height)] as [number, number, number, number];
    const started = performance.now();
    let done: () => void = () => {};
    quiet = new Promise((resolve) => (done = resolve));
    copying = true;
    try {
      const copied = await toEngine(source, { x, y, width: w, height: h }, width, height);
      conversion = copied.how;
      copyMs = performance.now() - started;
      // A tick has a new frame only when the engine took the copy.
      fresh = copied.taken;
      if (fresh && recording && lastTick?.area && now - recording.lastAt >= RECORD_EVERY_MS) {
        const whole = await wholePicture(source, width, height, copied.planes);
        // The engine read converted planes but the recorded picture is the browser's conversion.
        save = { bytes: whole.bytes, width, height, blended: copied.planes && !whole.planes };
      }
    } catch (error) {
      post({ type: "problem", message: `Copying the frame failed: ${error}` });
    } finally {
      source.close();
      copying = false;
      done();
    }
  }
  const ticked = performance.now();
  let report: TickReport;
  try {
    report = JSON.parse(engine.tick(ticked, Date.now()));
  } catch (error) {
    // A panic in WebAssembly leaves the instance unusable; the page must be reloaded.
    post({ type: "problem", message: `The engine stopped: ${mesovibe.panic_message() ?? error}. Reload the page.` });
    dead = true;
    sharing = false;
    stopDemo();
    post({ type: "ended" });
    return;
  }
  const tickMs = performance.now() - ticked;
  if (report.area && locatedAfterMs === null) locatedAfterMs = now - shareStarted;
  if (sizeChangedAt !== null && report.state === "Capturing" && !report.window?.minimized) {
    relocatedAfterMs = now - sizeChangedAt;
    sizeChangedAt = null;
  }
  lastTick = report;
  history.push({ at: now, fresh, copyMs, tickMs });
  while ((history[0]?.at ?? now) < now - 60_000) history.shift();
  if (save && recording) {
    try {
      await record(recording, save, report, now);
    } catch (error) {
      recording = null;
      post({ type: "problem", message: `Recording stopped: ${error}` });
    }
  }
  post({ type: "stats", stats: stats(now) });
}

function spread(values: number[]): Spread {
  if (values.length === 0) return { mean: null, max: null };
  return { mean: values.reduce((a, b) => a + b, 0) / values.length, max: Math.max(...values) };
}

function stats(now: number): Stats {
  const copies = history.flatMap((h) => (h.copyMs === null ? [] : [h.copyMs]));
  const span = Math.min(60_000, now - (history[0]?.at ?? now) + TICK_MS);
  const busy = history.reduce((sum, h) => sum + (h.copyMs ?? 0) + h.tickMs, 0);
  return {
    tick: lastTick,
    method,
    frame,
    conversion,
    locatedAfterMs,
    relocatedAfterMs,
    ticksPerMinute: history.length,
    freshPerMinute: history.filter((h) => h.fresh).length,
    copyMs: spread(copies),
    tickMs: spread(history.map((h) => h.tickMs)),
    busyShare: span > 0 ? busy / span : 0,
  };
}

async function startRun(folder: FileSystemDirectoryHandle, label: string) {
  const at = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  const day = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  const name = `${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}-${label.replace(/[^\w-]+/g, "-")}`;
  const run = await (await folder.getDirectoryHandle(day, { create: true })).getDirectoryHandle(name, { create: true });
  return { run, name: `${folder.name}/${day}/${name}`, started: performance.now(), saved: 0, lines: [], lastAt: 0, shape: null };
}

async function write(run: FileSystemDirectoryHandle, file: string, contents: Blob | string) {
  const writable = await (await run.getFileHandle(file, { create: true })).createWritable();
  await writable.write(contents);
  await writable.close();
}

/**
 * Saves one whole shared picture into the run. meta.json describes the game area of the first frame
 * saved, and the replay tools read every frame by it, so a frame of another size or area ends the
 * run instead: start a new recording for the new size.
 */
async function record(
  run: NonNullable<typeof recording>,
  picture: { bytes: Uint8Array; width: number; height: number; blended: boolean },
  report: TickReport,
  now: number,
) {
  const { bytes, width, height } = picture;
  const blurred = report.exact_color !== true || picture.blended;
  if (!report.window || !report.area) return;
  const shape = JSON.stringify([width, height, report.window, report.area, blurred]);
  if (run.shape !== null && shape !== run.shape) {
    recording = null;
    post({ type: "problem", message: "The game's size or the way colors are read changed, so recording stopped. Start a new recording." });
    return;
  }
  const rgba = new Uint8ClampedArray(bytes.length);
  for (let i = 0; i < bytes.length; i += 4) {
    rgba[i] = bytes[i + 2]!;
    rgba[i + 1] = bytes[i + 1]!;
    rgba[i + 2] = bytes[i]!;
    rgba[i + 3] = bytes[i + 3]!;
  }
  const png = new OffscreenCanvas(width, height);
  png.getContext("2d", { colorSpace: "srgb" })!.putImageData(new ImageData(rgba, width, height, { colorSpace: "srgb" }), 0, 0);
  const file = `${String(run.saved + 1).padStart(6, "0")}.png`;
  await write(run.run, file, await png.convertToBlob({ type: "image/png" }));
  if (run.shape === null) {
    const { width: w, height: h } = report.window;
    const { scale } = report.area;
    const meta = {
      tool: "browser-test",
      toolVersion: 1,
      os: (navigator as unknown as { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform,
      browser: navigator.userAgent,
      colorSpace: "sRGB",
      copy: conversion,
      // Whether the readers read the colors as blurred: shared across game pixels by video.
      blurred,
      frameFormat: frame?.format ?? null,
      frameColorSpace: frame?.colorSpace ?? null,
      hz: 1,
      startedAt: Date.now(),
      scale,
      game: { width: w, height: h },
      window: { frame: { x: 0, y: 0 }, client: { x: report.area.left, y: report.area.top, width: w * scale, height: h * scale } },
    };
    await write(run.run, "meta.json", JSON.stringify(meta));
    run.shape = shape;
  }
  run.saved += 1;
  run.lastAt = now;
  run.lines.push(JSON.stringify({ file, atMs: Math.round(now - run.started) }));
  await write(run.run, "frames.jsonl", `${run.lines.join("\n")}\n`);
  post({ type: "recorded", count: run.saved, folder: run.name });
}

/** Ends the wait between ticks early: a share started, so the 2-second idle wait mustn't delay it. */
let wake: () => void = () => {};

async function loop() {
  await ready;
  while (!dead) {
    const started = performance.now();
    try {
      await tick();
    } catch (error) {
      post({ type: "problem", message: `A tick failed: ${error}` });
    }
    const wait = (sharing ? TICK_MS : IDLE_TICK_MS) - (performance.now() - started);
    await new Promise<void>((resolve) => {
      wake = resolve;
      setTimeout(resolve, Math.max(0, wait));
    });
  }
}

void loop();
