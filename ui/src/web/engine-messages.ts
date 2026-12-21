// What the browser version's page and its engine worker say to each other.

import type { Event as GameEvent } from "@mesovibe/sdk";

import type { ChatLine, Status } from "../ipc.js";

/** The readers' shapes and the map name pictures kept from earlier sessions, as the engine handed them over to keep. */
export interface Kept {
  expBar: string | null;
  mesos: string | null;
  names: string | null;
}

/** A reader whose shapes are kept. */
export type Reader = "expBar" | "mesos";

/** What one tick hands the page: what the app's engine loop emits to its panel and keeps. */
export interface HostOut {
  status: Status;
  /** The game events, stamped with the time since the epoch. */
  events: { atMs: number; event: GameEvent }[];
  /** New and newly whole chat lines. */
  chat: ChatLine[];
  /** The map name pictures to keep, whole, when a map settled; else null. */
  names: string | null;
  /** The readers' shapes to keep, then to say were kept (`kept`); null for none. */
  keep: { reader: Reader; text: string | null }[];
}

export type ToEngine =
  /** The first message: the engine starts from what was kept. */
  | { type: "start"; kept: Kept }
  /** A share began: its frames come straight from its track, or (null) as `frame` messages. Each
   * share handed over has its own `id`, so the end of one it replaced isn't taken for its own. */
  | { type: "share"; id: number; readable: ReadableStream<VideoFrame> | null }
  | { type: "frame"; frame: VideoFrame }
  /** The share ended. */
  | { type: "end" }
  /** The player pressed Retry after capture was blocked. */
  | { type: "retry" }
  /** A reader's shapes were kept. */
  | { type: "kept"; reader: Reader; text: string | null }
  /** The chat lines read so far. */
  | { type: "history" };

export type FromEngine =
  | { type: "tick"; host: HostOut }
  | { type: "history"; lines: ChatLine[] }
  /** The frames of share `id` stopped: the player stopped sharing, or the game closed. */
  | { type: "ended"; id: number }
  /** The engine failed and this worker is done; the page starts another. */
  | { type: "failed"; message: string };
