// Free Market prices in the browser: the same price file the app downloads from mesovibe.com's
// price service (web/api), on the app's schedule (app/src/prices.rs), kept in this browser for the
// next visit and for when the service can't be reached. The page asks its own site, so the request
// carries nothing about the player or the game. The engine reads the file and answers the Prices
// tab from it, through the same code as the app.
//
//   start ──5 s──► download ─┬─ new file (200) ───► read by the engine, kept, the panel told
//                            ├─ same file (304) ──► noted
//                            └─ offline, or the service down ──► the copy kept stays
//   then 30 min after each Cozy update (00:30, 06:30, 12:30, 18:30 UTC) plus up to 10 min, never
//   within an hour of the last try; an hour after a failure while there's no copy at all

import type { PriceStatus } from "../ipc.js";
import type { FileAnswer } from "./engine-messages.js";

/** The price service, on the page's own site. */
export const PRICES_URL = "/api/prices";

/** The first download, once the page has started. */
const FIRST_MS = 5_000;
/** Cozy updates at these UTC hours; the service rebuilds the file 15 minutes later. */
const SLOT_HOURS = [0, 6, 12, 18];
/** Downloads come this long after each hour, once the new file has been built. */
const SLOT_MINUTE = 30;
/** Each player's download comes up to this much later, so players don't all ask at once. */
export const SPREAD_MS = 10 * 60_000;
/** Never more than one download an hour, whatever the schedule says. */
const MIN_GAP_MS = 60 * 60_000;
/** The longest wait before the schedule is read again: a hidden tab's timers run late, and a
 * computer that slept missed them. */
const WAKE_MS = 10 * 60_000;

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/**
 * When the next download is due (ms since the epoch), after one tried at `triedMs`: the next slot
 * after it, but never within an hour of it. While there's no copy at all, a failure is tried again
 * an hour later, so a first visit while offline doesn't wait hours for prices.
 */
export function nextDownload(triedMs: number, ok: boolean, hasCopy: boolean, spreadMs: number): number {
  const gap = triedMs + MIN_GAP_MS;
  if (!ok && !hasCopy) return gap;
  const day = Math.floor(triedMs / DAY) * DAY;
  const slots = [0, 1].flatMap((d) => SLOT_HOURS.map((h) => day + d * DAY + h * HOUR + SLOT_MINUTE * 60_000 + spreadMs));
  return Math.max(slots.find((at) => at > triedMs) ?? gap, gap);
}

/** What the price service answered. */
export interface Fetched {
  status: number;
  etag: string | null;
  text: string | null;
}

export interface PriceOptions {
  /** Asks the price service, sending the ETag of the copy kept. Rejects when it can't be reached. */
  fetch(etag: string | null): Promise<Fetched>;
  /** The copy kept in this browser. */
  load(): Promise<{ text: string; etag: string | null } | null>;
  save(text: string, etag: string | null): Promise<void>;
  /** Hands a price file to the engine; null while no engine runs. */
  read(text: string): Promise<FileAnswer | null>;
  now(): number;
  /** Runs `then` after `ms`. */
  wait(ms: number, then: () => void): void;
  /** A fresh spread, from 0 to [`SPREAD_MS`]. */
  spread(): number;
  onStatus(status: PriceStatus): void;
}

export class PriceDownloads {
  private current: PriceStatus = { downloading: false, failed: false, updated: null, checkedAtMs: null };
  private etag: string | null = null;
  private hasCopy = false;
  private due = 0;
  private readonly options: PriceOptions;

  constructor(options: PriceOptions) {
    this.options = options;
  }

  get status(): PriceStatus {
    return this.current;
  }

  /** Reads the copy kept, if any, then downloads when due, for as long as the page is open. */
  async start(): Promise<void> {
    const kept = await this.options.load();
    if (kept !== null) {
      const answer = await this.options.read(kept.text);
      if (answer !== null && "updated" in answer) {
        this.hasCopy = true;
        this.etag = kept.etag;
        this.set({ updated: answer.updated });
      }
      // A copy that can't be read is downloaded whole again: its ETag isn't sent.
    }
    this.due = this.options.now() + FIRST_MS;
    this.schedule();
  }

  /** One download now. Whether the price service answered. */
  async download(): Promise<boolean> {
    this.set({ downloading: true });
    let ok = false;
    let update: Partial<PriceStatus> = {};
    try {
      const fetched = await this.options.fetch(this.etag);
      if (fetched.status === 304) ok = true;
      else if (fetched.status === 200 && fetched.text !== null) {
        const answer = await this.options.read(fetched.text);
        if (answer !== null && "updated" in answer) {
          ok = true;
          this.hasCopy = true;
          this.etag = fetched.etag;
          update = { updated: answer.updated };
          // Kept for the next visit; if that fails, this visit still uses it.
          await this.options.save(fetched.text, fetched.etag).catch(() => {});
        }
      }
    } catch {
      // Offline, or the service down: the copy kept stays.
    }
    this.set({ ...update, downloading: false, failed: !ok, ...(ok ? { checkedAtMs: this.options.now() } : {}) });
    return ok;
  }

  private schedule() {
    const left = this.due - this.options.now();
    if (left > 0) {
      this.options.wait(Math.min(left, WAKE_MS), () => this.schedule());
      return;
    }
    const tried = this.options.now();
    void this.download().then((ok) => {
      this.due = nextDownload(tried, ok, this.hasCopy, this.options.spread());
      this.schedule();
    });
  }

  private set(change: Partial<PriceStatus>) {
    this.current = { ...this.current, ...change };
    this.options.onStatus(this.current);
  }
}

/** The price service, through the browser's `fetch`. The browser's own cache is bypassed: the copy kept here is the cache. */
export async function fetchPrices(etag: string | null): Promise<Fetched> {
  const response = await fetch(PRICES_URL, {
    cache: "no-store",
    credentials: "omit",
    headers: etag === null ? {} : { "If-None-Match": etag },
  });
  return {
    status: response.status,
    etag: response.headers.get("ETag"),
    text: response.status === 200 ? await response.text() : null,
  };
}
