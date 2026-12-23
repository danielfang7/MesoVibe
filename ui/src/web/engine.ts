// The page's side of the browser version's engine: starts the engine worker from the shapes the
// readers kept, hands it the shared window's frames, and passes on what each tick brings.
//
// A panic in WebAssembly can't be caught and leaves its instance unusable, so after an engine error
// the page starts a fresh worker from the kept shapes, as the app starts a fresh engine after a
// panic. One that keeps failing would restart forever, so the third error within a minute stops
// reading until the player presses Retry ([`Recovery`]). A fresh worker needs the share's frames
// again, and a stream of frames can be handed to one worker only, so each worker gets its own.

import type { ChatLine, World } from "../ipc.js";
import type { FileAnswer, FromEngine, HostOut, Kept, PriceAsk, Reader, ToEngine } from "./engine-messages.js";

/** Errors within [`WINDOW_MS`] that stop reading. */
export const MAX_ERRORS = 3;
export const WINDOW_MS = 60_000;

/** The words for reading stopped by errors. */
export const STOPPED = "Reading stopped after an error.";

/** How the page answers engine errors: start a fresh engine, or stop at the third within a minute. */
export class Recovery {
  private errors: number[] = [];

  /** An error at `now` (milliseconds): start a fresh engine, or stop for the third within a minute. */
  failed(now: number): "restart" | "stop" {
    this.errors = this.errors.filter((at) => now - at < WINDOW_MS);
    this.errors.push(now);
    return this.errors.length >= MAX_ERRORS ? "stop" : "restart";
  }

  /** The player pressed Retry: earlier errors don't count. */
  reset(): void {
    this.errors = [];
  }
}

/** What the client needs of a worker, so a test can stand one in. */
export interface WorkerLike {
  postMessage(data: ToEngine, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<FromEngine>) => void) | null;
}

/** A share's frames for one worker: a stream straight from its track, or frames the page sends. */
export interface Feed {
  readable: ReadableStream<VideoFrame> | null;
  /** Stops the frames: the share ended, or the worker was replaced. */
  stop(): void;
}

export interface EngineOptions {
  /** A new engine worker. */
  spawn(): WorkerLike;
  /** The shapes and pictures kept, read again each time a worker starts. */
  kept(): Promise<Kept>;
  /** Frames of `share` for a new worker; `send` hands one over when they don't come as a stream. */
  feed(share: MediaStream, send: (frame: VideoFrame) => void): Feed;
  onTick(host: HostOut): void;
  /** The share's frames stopped: the player stopped sharing, or the game closed. */
  onEnded(): void;
  /** Reading stopped after errors, until Retry. */
  onStopped(message: string): void;
  /** The time in milliseconds, for counting errors. */
  now(): number;
}

export class EngineClient {
  private worker: WorkerLike | null = null;
  private share: MediaStream | null = null;
  private feed: Feed | null = null;
  /** The number of the share last handed to a worker. */
  private shareId = 0;
  private readonly recovery = new Recovery();
  private stopped = false;
  private readonly waiting: ((lines: ChatLine[]) => void)[] = [];
  /** Price questions waiting for their answers, by id. */
  private readonly asked = new Map<number, (answer: unknown) => void>();
  private askId = 0;
  /** The price file the engine read, the price settings and whether "What MesoVibe sees" is open, handed again to each fresh worker. */
  private prices: string | null = null;
  private priceSettings: { label: boolean; world: World } | null = null;
  private watching = false;

  private readonly options: EngineOptions;

  constructor(options: EngineOptions) {
    this.options = options;
  }

  /** Starts a worker from what was kept, and hands it the share if one is live. */
  async start(): Promise<void> {
    const kept = await this.options.kept();
    const worker = this.options.spawn();
    this.worker = worker;
    worker.onmessage = (event) => this.heard(worker, event.data);
    worker.postMessage({ type: "start", kept });
    if (this.prices !== null) worker.postMessage({ type: "ask", id: ++this.askId, ask: { kind: "file", text: this.prices } });
    if (this.priceSettings !== null) worker.postMessage({ type: "priceSettings", ...this.priceSettings });
    if (this.watching) worker.postMessage({ type: "watch", on: true });
    if (this.share !== null) this.handOver(this.share);
  }

  /** A price question for the engine; null while no engine runs, or when it failed before answering. */
  ask(ask: PriceAsk): Promise<unknown> {
    const worker = this.worker;
    if (worker === null) return Promise.resolve(null);
    const id = ++this.askId;
    return new Promise((resolve) => {
      this.asked.set(id, resolve);
      worker.postMessage({ type: "ask", id, ask });
    });
  }

  /** A downloaded price file for the engine to read. Kept for fresh workers once it's read. */
  async readPrices(text: string): Promise<FileAnswer | null> {
    const answer = (await this.ask({ kind: "file", text })) as FileAnswer | null;
    if (answer !== null && "updated" in answer) this.prices = text;
    return answer;
  }

  /** The player's price settings: the tooltip reader is on while `label` is. */
  setPriceSettings(label: boolean, world: World): void {
    this.priceSettings = { label, world };
    this.worker?.postMessage({ type: "priceSettings", label, world });
  }

  /** The player's answer to "Which item is this?". */
  teach(token: number, choice: string | null): void {
    this.worker?.postMessage({ type: "teach", token, choice });
  }

  /** The level the player typed when the strip asked for it. */
  teachLevel(level: number): void {
    this.worker?.postMessage({ type: "teachLevel", level });
  }

  /** The panel opened "What MesoVibe sees" (true) or left it: ticks bring its picture while it's open. */
  watch(on: boolean): void {
    this.watching = on;
    this.worker?.postMessage({ type: "watch", on });
  }

  /** A share began: its frames go to the engine. */
  shareWindow(share: MediaStream): void {
    this.share = share;
    if (this.worker !== null) this.handOver(share);
  }

  /** The player stopped the share, or the page ended it. */
  endShare(): void {
    this.share = null;
    this.feed?.stop();
    this.feed = null;
    this.worker?.postMessage({ type: "end" });
  }

  /** Reading stopped after errors and can be retried. */
  get isStopped(): boolean {
    return this.stopped;
  }

  /** Retry: after errors stopped reading, a fresh start; otherwise, capture looks for the game again. */
  async retry(): Promise<void> {
    if (!this.stopped) {
      this.worker?.postMessage({ type: "retry" });
      return;
    }
    this.stopped = false;
    this.recovery.reset();
    await this.start();
  }

  /** A reader's shapes were kept. */
  kept(reader: Reader, text: string | null): void {
    this.worker?.postMessage({ type: "kept", reader, text });
  }

  /** The chat lines read so far; none while no engine runs. */
  chatHistory(): Promise<ChatLine[]> {
    if (this.worker === null) return Promise.resolve([]);
    return new Promise((resolve) => {
      this.waiting.push(resolve);
      this.worker?.postMessage({ type: "history" });
    });
  }

  private handOver(share: MediaStream) {
    this.feed?.stop();
    const worker = this.worker!;
    const feed = this.options.feed(share, (frame) => worker.postMessage({ type: "frame", frame }, [frame]));
    this.feed = feed;
    const transfer: Transferable[] = feed.readable === null ? [] : [feed.readable];
    this.shareId += 1;
    worker.postMessage({ type: "share", id: this.shareId, readable: feed.readable }, transfer);
  }

  private heard(worker: WorkerLike, data: FromEngine) {
    // A replaced worker's last words don't count.
    if (worker !== this.worker) return;
    switch (data.type) {
      case "tick":
        this.options.onTick(data.host);
        break;
      case "history":
        for (const resolve of this.waiting.splice(0)) resolve(data.lines);
        break;
      case "answer":
        this.asked.get(data.id)?.(data.answer);
        this.asked.delete(data.id);
        break;
      case "ended":
        // The end of a share this one replaced can arrive after it was handed over.
        if (data.id === this.shareId && this.share !== null) {
          this.share = null;
          this.feed?.stop();
          this.feed = null;
          this.options.onEnded();
        }
        break;
      case "failed":
        this.failed(worker, data.message);
        break;
    }
  }

  private failed(worker: WorkerLike, message: string) {
    console.warn(`The engine stopped: ${message}`);
    worker.terminate();
    this.worker = null;
    this.feed?.stop();
    this.feed = null;
    for (const resolve of this.waiting.splice(0)) resolve([]);
    for (const resolve of this.asked.values()) resolve(null);
    this.asked.clear();
    if (this.recovery.failed(this.options.now()) === "restart") {
      void this.start();
      return;
    }
    this.stopped = true;
    this.options.onStopped(STOPPED);
  }
}
