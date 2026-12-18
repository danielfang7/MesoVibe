// The test page's engine worker: keeps the newest frame of the share, and every 250 ms copies the
// part of it the engine asks for into WebAssembly memory and ticks the engine, as the app's engine
// thread does with its own capture. It measures what deciding on a browser version needs: whether
// frames copy into exact BGRA, how many ticks get a new frame, how long copying and reading take,
// and how soon the game area is found. With a folder chosen, it also records a frame a second as a run the replay
// tools read (meta.json, numbered PNGs, frames.jsonl). Recordings show other players' names: keep
// them out of the repo.

import init, * as mesovibe from "../../wasm/pkg/mesovibe_wasm.js";
import type { FromWorker, Spread, Stats, TickReport, ToWorker } from "./messages";

const TICK_MS = 250;
const IDLE_TICK_MS = 2_000;
const RECORD_EVERY_MS = 1_000;

const post = (data: FromWorker) => self.postMessage(data);

/** The demo build's synthetic windows, when the module has them. */
const demo = mesovibe as unknown as {
  demo_window?: (step: number, hud: boolean, w: number, h: number, title: number, border: number) => Uint8Array;
  demo_size?: (w: number, h: number, title: number, border: number) => Uint32Array;
};

let memory: WebAssembly.Memory;
let engine: mesovibe.Engine;
/** Whether copyTo honours `format: "BGRA"`, converting any frame to it. */
let converts = false;

/** The newest frame, not yet ticked on: the reader replaces it (closing the old one) as frames come. */
let newest: VideoFrame | null = null;
let arrived = 0;
let used = 0;

let method: "copyTo" | "canvas" = "copyTo";
let sharing = false;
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

function demoFrame() {
  // Making a demo picture allocates in the engine's memory, which may move it under a copy.
  if (!demo.demo_window || !demo.demo_size || copying) return;
  const [width, height] = [...demo.demo_size(1366, 768, 31, 1)] as [number, number];
  // A new EXP every two seconds, so the digits get confirmed as the bar moves.
  const bytes = demo.demo_window(Math.floor(demoStep / 8), true, 1366, 768, 31, 1);
  demoStep += 1;
  keep(new VideoFrame(bytes, { format: "BGRA", codedWidth: width, codedHeight: height, timestamp: performance.now() * 1000 }));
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
      shareStarted = performance.now();
      locatedAfterMs = relocatedAfterMs = sizeChangedAt = null;
      size = null;
      arrived = used = 0;
      wake();
      if (data.source === "stream") void read(data.readable);
      if (data.source === "demo") {
        if (!demo.demo_window) {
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

/** Copies `rect` of `source` (in its visible area's pixels) into `out` as BGRA. Says how. */
async function copy(source: VideoFrame, rect: { x: number; y: number; width: number; height: number }, out: Uint8Array): Promise<string> {
  const visible = source.visibleRect!;
  const native = source.format;
  const coded = { x: visible.x + rect.x, y: visible.y + rect.y, width: rect.width, height: rect.height };
  const layout = [{ offset: 0, stride: rect.width * 4 }];
  let refused = "";
  if (method === "copyTo") {
    try {
      if (converts) {
        await source.copyTo(out, { rect: coded, layout, format: "BGRA", colorSpace: "srgb" } as VideoFrameCopyToOptions);
        return "copyTo converts to BGRA in sRGB";
      }
      if (native === "BGRA" || native === "BGRX" || native === "RGBA" || native === "RGBX") {
        await source.copyTo(out, { rect: coded, layout });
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
  return method === "copyTo" ? `copyTo can't convert ${native}; drawn on a canvas` : "drawn on a canvas";
}

async function tick() {
  const now = performance.now();
  let fresh = false;
  let copyMs: number | null = null;
  let save: { bytes: Uint8Array; width: number; height: number } | null = null;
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
    const at = engine.buffer(w * h * 4);
    const started = performance.now();
    let done: () => void = () => {};
    quiet = new Promise((resolve) => (done = resolve));
    copying = true;
    try {
      conversion = await copy(source, { x, y, width: w, height: h }, new Uint8Array(memory.buffer, at, w * h * 4));
      copyMs = performance.now() - started;
      // A tick has a new frame only when the engine took the copy.
      fresh = engine.set_picture(width, height, x, y, w, h, true);
      if (fresh && recording && lastTick?.area && now - recording.lastAt >= RECORD_EVERY_MS) {
        const bytes = new Uint8Array(width * height * 4);
        await copy(source, { x: 0, y: 0, width, height }, bytes);
        save = { bytes, width, height };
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
    report = JSON.parse(engine.tick(ticked));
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
  picture: { bytes: Uint8Array; width: number; height: number },
  report: TickReport,
  now: number,
) {
  const { bytes, width, height } = picture;
  if (!report.window || !report.area) return;
  const shape = JSON.stringify([width, height, report.window, report.area]);
  if (run.shape !== null && shape !== run.shape) {
    recording = null;
    post({ type: "problem", message: "The game's size changed, so recording stopped. Start a new recording for the new size." });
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
