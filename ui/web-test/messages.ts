// What the test page and its engine worker say to each other.

/** A tick as the engine reports it (wasm/src/lib.rs `report`). */
export interface TickReport {
  state: "NoGame" | "Capturing" | "Paused" | "CaptureBlocked";
  /** The game window as the engine reads it: at the game's own size, scale 1 (a Retina picture's blocks are averaged). */
  window: { width: number; height: number; scale: number; minimized: boolean } | null;
  /** Where the game area is in the shared picture, in its pixels, and its pixels per game pixel. */
  area: { left: number; top: number; scale: number } | null;
  /** Whether the readers trust each game pixel's color, or read it as blurred; null with no area. */
  exact_color: boolean | null;
  exp:
    | { level: number | null; exp: number | null; pct_hundredths: number; confirmed: boolean }
    | { unreadable: string }
    | null;
  events: { type: string; [field: string]: unknown }[];
  whole: boolean;
  stale: boolean;
  error: string | null;
}

/** A mean and a largest value, in milliseconds. */
export interface Spread {
  mean: number | null;
  max: number | null;
}

export interface Stats {
  tick: TickReport | null;
  method: "planes" | "copyTo" | "canvas";
  frame: { format: string | null; width: number; height: number; colorSpace: unknown } | null;
  /** How the copy got to BGRA: the engine converting the video's planes, copyTo converting, copied as it was, swapped from RGBA, or drawn on a canvas. */
  conversion: string | null;
  /** From the share's start to the game area found. */
  locatedAfterMs: number | null;
  /** From the shared picture's size changing to the area found again. */
  relocatedAfterMs: number | null;
  ticksPerMinute: number;
  freshPerMinute: number;
  copyMs: Spread;
  tickMs: Spread;
  /** The share of the last minute the worker spent copying and in the engine. */
  busyShare: number;
}

export type ToWorker =
  | { type: "start"; source: "stream"; readable: ReadableStream<VideoFrame> }
  | { type: "start"; source: "frames" | "demo" }
  | { type: "frame"; frame: VideoFrame }
  | { type: "end" }
  | { type: "method"; method: "planes" | "copyTo" | "canvas" }
  | { type: "record"; folder: FileSystemDirectoryHandle | null; label: string };

export type FromWorker =
  | { type: "stats"; stats: Stats }
  | { type: "recorded"; count: number; folder: string }
  | { type: "problem"; message: string }
  | { type: "ended" };
