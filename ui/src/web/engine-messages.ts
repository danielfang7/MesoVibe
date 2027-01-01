// What the browser version's page and its engine worker say to each other.

import type { Event as GameEvent } from "@mesovibe/sdk";

import type { ChatLine, LabelSays, Pointed, Status, World } from "../ipc.js";

/** The readers' shapes and the map name pictures kept from earlier sessions, as the engine handed them over to keep. */
export interface Kept {
  expBar: string | null;
  mesos: string | null;
  /** The item tooltip reader's learned letters, and the names the player said aren't items. */
  tooltipFont: string | null;
  tooltipDismissed: string | null;
  names: string | null;
}

/** A reader whose learning is kept. */
export type Reader = "expBar" | "mesos" | "tooltipFont" | "tooltipDismissed";

/** A question for the engine about prices: the price file to read, or one of the Prices tab's lookups. */
export type PriceAsk =
  | { kind: "file"; text: string }
  | { kind: "search"; query: string; world: World }
  | { kind: "rows"; ids: number[]; world: World }
  | { kind: "movers"; world: World }
  | { kind: "item"; id: number; world: World }
  | { kind: "page"; id: number | null; world: World };

/** What the engine made of a price file: when each world's prices were last updated, or why it can't read it. */
export type FileAnswer = { updated: { windia: string; zenith: string } } | { error: string };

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
  /** The item the player points at, for the Prices tab, when that changed; else null. */
  pointed: Pointed | null;
  /** What the price label says of the item the player points at now, for the pop-out; else null. */
  label: LabelSays | null;
  /** While "What MesoVibe sees" is open, the rows the engine read as a PNG data URL, at most once a second; else null. */
  snapshot: string | null;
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
  | { type: "history" }
  /** A price question, answered by an `answer` with the same `id`. */
  | { type: "ask"; id: number; ask: PriceAsk }
  /** The tooltip reader is on while `label` is (the player wants the item they point at in Prices), for `world`'s prices. */
  | { type: "priceSettings"; label: boolean; world: World }
  /** The player's answer to "Which item is this?": the item's name, or null for "None of these". */
  | { type: "teach"; token: number; choice: string | null }
  /** The level the player typed when the strip asked for it. */
  | { type: "teachLevel"; level: number }
  /** The panel opened "What MesoVibe sees" (true) or left it. */
  | { type: "watch"; on: boolean };

export type FromEngine =
  | { type: "tick"; host: HostOut }
  | { type: "history"; lines: ChatLine[] }
  /** The answer to the `ask` with this `id`: JSON as the engine gives it, or null without an engine. */
  | { type: "answer"; id: number; answer: unknown }
  /** The frames of share `id` stopped: the player stopped sharing, or the game closed. */
  | { type: "ended"; id: number }
  /** The engine failed and this worker is done; the page starts another. */
  | { type: "failed"; message: string };
