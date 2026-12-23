// The browser version's engine worker: the engine in WebAssembly, ticking every 250 ms while a
// share lasts and every 2 s without one, as the app's engine thread does. Each tick copies the part
// of the newest frame the engine asks for (./frames.ts) and hands the page what the app's engine
// loop emits: the status, game events, chat lines, and what to keep. The shared window's frames
// stay in this worker; only readings leave it, and nothing leaves the browser (see Fair play in
// README.md).
//
// A panic in WebAssembly can't be caught and leaves the instance unusable: the worker says so and
// stops, and the page starts a fresh one from the kept shapes (./engine.ts).

import init, * as mesovibe from "../../../wasm/pkg/mesovibe_wasm.js";
import type { FromEngine, HostOut, PriceAsk, ToEngine } from "./engine-messages.js";
import { type Copier, copyToConverts, toEngine } from "./frames.js";
import { FrameSlot } from "./slot.js";

const TICK_MS = 250;
const IDLE_TICK_MS = 2_000;

const post = (data: FromEngine) => self.postMessage(data);

let memory: WebAssembly.Memory;
let engine: mesovibe.Engine | null = null;
const copier: Copier = { method: "planes", converts: false, fromFrames: false, canvas: null };
const slot = new FrameSlot<VideoFrame>();
let sharing = false;
/** The page's number for the share being read. */
let shareId = 0;
let reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
let failed = false;
/** Settles once no copy is under way: a share ends only after the copy it would cut short. */
let quiet: Promise<void> = Promise.resolve();
/** Ends the wait for the next tick early: a share began. */
let wake = () => {};

const ready = (async () => {
  memory = (await init()).memory;
  copier.converts = await copyToConverts();
})();

self.addEventListener("message", (event: MessageEvent<ToEngine>) => void receive(event.data));

async function receive(data: ToEngine) {
  await ready;
  if (failed) {
    if (data.type === "frame") data.frame.close();
    return;
  }
  switch (data.type) {
    case "start":
      engine = mesovibe.Engine.restored(JSON.stringify(data.kept));
      void loop();
      break;
    case "share":
      await end(false);
      engine?.start_share();
      sharing = true;
      shareId = data.id;
      copier.fromFrames = data.readable === null;
      if (data.readable !== null) void read(data.readable);
      wake();
      break;
    case "frame":
      if (sharing) slot.put(data.frame);
      else data.frame.close();
      break;
    case "end":
      await end(true);
      break;
    case "retry":
      engine?.retry();
      break;
    case "kept":
      engine?.kept(data.reader, data.text);
      break;
    case "history":
      post({ type: "history", lines: JSON.parse(engine?.chat_history() ?? "[]") });
      break;
    case "ask":
      try {
        post({ type: "answer", id: data.id, answer: engine === null ? null : answer(engine, data.ask) });
      } catch (error) {
        post({ type: "answer", id: data.id, answer: null });
        if (error instanceof WebAssembly.RuntimeError) fail(error);
      }
      break;
    case "priceSettings":
      engine?.set_price_settings(data.label, data.world);
      break;
    case "teach":
      engine?.teach_tooltip(data.token, data.choice ?? undefined);
      break;
    case "teachLevel":
      engine?.teach_level(data.level);
      break;
    case "watch":
      engine?.watch(data.on);
      break;
  }
}

/** The engine's answer to a price question, through the same code as the app's. */
function answer(engine: mesovibe.Engine, ask: PriceAsk): unknown {
  switch (ask.kind) {
    case "file":
      return JSON.parse(engine.set_prices(new TextEncoder().encode(ask.text)));
    case "search":
      return JSON.parse(engine.price_search(ask.query, ask.world));
    case "rows":
      return JSON.parse(engine.price_rows(new Uint32Array(ask.ids), ask.world));
    case "movers":
      return JSON.parse(engine.price_movers(ask.world));
    case "item":
      return JSON.parse(engine.price_item(ask.id, ask.world));
    case "page":
      return engine.price_page(ask.id ?? undefined, ask.world) ?? null;
  }
}

async function read(readable: ReadableStream<VideoFrame>) {
  const mine = readable.getReader();
  reader = mine;
  try {
    for (;;) {
      const { value, done } = await mine.read();
      if (done) break;
      if (reader === mine) slot.put(value);
      else value.close();
    }
  } catch {
    // The share ended.
  } finally {
    if (reader === mine) await end(true);
  }
}

/** The share ended: its frames are forgotten. `say` tells the page. */
async function end(say: boolean) {
  if (!sharing) return;
  sharing = false;
  const id = shareId;
  const ended = reader;
  reader = null;
  void ended?.cancel().catch(() => {});
  slot.clear();
  await quiet;
  engine?.end_share();
  if (say) post({ type: "ended", id });
}

/** The engine panicked: this worker is done. */
function fail(error: unknown) {
  failed = true;
  slot.clear();
  void reader?.cancel().catch(() => {});
  post({ type: "failed", message: mesovibe.panic_message() ?? String(error) });
}

async function tick() {
  if (engine === null) return;
  // Out of the slot first, so a frame arriving mid-copy never closes the one being copied.
  const source = sharing ? slot.take() : null;
  if (source !== null) {
    const visible = source.visibleRect!;
    const [width, height] = [visible.width, visible.height];
    let done = () => {};
    quiet = new Promise((resolve) => (done = resolve));
    try {
      const [x, y, w, h] = [...engine.copy_rect(width, height)] as [number, number, number, number];
      await toEngine(engine, memory, copier, source, { x, y, width: w, height: h }, width, height);
    } catch (error) {
      // A frame that won't copy is skipped, and the tick reads nothing new; an engine that
      // trapped is done.
      if (error instanceof WebAssembly.RuntimeError) {
        fail(error);
        return;
      }
    } finally {
      source.close();
      done();
    }
  }
  let out: string;
  try {
    out = engine.tick(performance.now(), Date.now());
  } catch (error) {
    fail(error);
    return;
  }
  post({ type: "tick", host: (JSON.parse(out) as { host: HostOut }).host });
}

async function loop() {
  while (!failed) {
    const started = performance.now();
    await tick();
    const wait = (sharing ? TICK_MS : IDLE_TICK_MS) - (performance.now() - started);
    await new Promise<void>((resolve) => {
      wake = resolve;
      setTimeout(resolve, Math.max(0, wait));
    });
  }
}
