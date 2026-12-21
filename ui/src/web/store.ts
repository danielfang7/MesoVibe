// What the browser version keeps in this browser: settings, each plugin's data, the readers'
// shapes and the map name pictures, and the last price file with Recently checked, in IndexedDB. It keeps the app's rules (app/src/store.rs): a
// plugin may keep at most 4 MB, and a plugin whose data couldn't be read has its saves refused
// until a read works, so a plugin that started with nothing never saves over its history. Nothing
// leaves the browser.
//
// A browser that won't keep anything (some private windows) still reads the game: the store keeps
// everything in memory for the visit and says so (`kept`), for the page to tell the player.

import type { Settings } from "../ipc.js";
import type { Kept, Reader } from "./engine-messages.js";

/** The largest data a plugin may keep, as in the app: enough for months of session history. */
export const MAX_PLUGIN_BYTES = 4 * 1024 * 1024;

/** The kinds of things kept, each in its own place. */
export type Shelf = "settings" | "plugins" | "knowledge" | "names" | "prices";
const SHELVES: Shelf[] = ["settings", "plugins", "knowledge", "names", "prices"];

/** Items Recently checked keeps, as in the app. */
export const RECENT_MAX = 8;

/** Where things are kept: IndexedDB in a browser, a map in tests and in browsers that keep nothing. */
export interface KeyValue {
  get(shelf: Shelf, key: string): Promise<string | undefined>;
  put(shelf: Shelf, key: string, value: string): Promise<void>;
}

/** The settings a new visit starts with: the app's, but without the Dock and the mini-HUD window, which only the app has. */
export const DEFAULT_SETTINGS: Settings = {
  firstRunDone: false,
  look: null,
  safeMode: false,
  dock: false,
  miniHud: false,
  miniHudCorner: "top-right",
  chatOverlay: false,
  chatOverlayChannels: { whisper: true, party: true, friend: true },
  chatOverlayColors: { whisper: "#66ff66", party: "#ff88cc", friend: "#ffaa44" },
  chatOverlayPosition: "left",
  priceWorld: "windia",
  priceLabel: true,
};

export class Store {
  private readonly kv: KeyValue;
  /** Things are kept beyond this visit. */
  readonly kept: boolean;
  /** Plugins whose data couldn't be read since the last read that worked: their saves are refused. */
  private readonly unreadable = new Set<string>();

  constructor(kv: KeyValue, kept: boolean) {
    this.kv = kv;
    this.kept = kept;
  }

  /** The browser's store, or one that keeps things for this visit only when the browser won't. */
  static async open(): Promise<Store> {
    try {
      const kv = await openIndexedDb();
      // Asked for, not counted on: a browser that grants it is less likely to clear the data.
      void navigator.storage?.persist?.().catch(() => false);
      return new Store(kv, true);
    } catch {
      return new Store(memory(), false);
    }
  }

  async pluginGet(plugin: string): Promise<unknown> {
    let text: string | undefined;
    try {
      text = await this.kv.get("plugins", plugin);
    } catch (error) {
      this.unreadable.add(plugin);
      throw new Error(`the browser couldn't open it (${error})`);
    }
    if (text === undefined) {
      this.unreadable.delete(plugin);
      return null;
    }
    try {
      const value: unknown = JSON.parse(text);
      this.unreadable.delete(plugin);
      return value;
    } catch {
      this.unreadable.add(plugin);
      throw new Error("its saved data can't be understood");
    }
  }

  async pluginSet(plugin: string, value: unknown): Promise<void> {
    if (this.unreadable.has(plugin)) {
      throw new Error(`${plugin}'s saved data couldn't be read, so nothing is saved over it`);
    }
    const text = JSON.stringify(value);
    const size = new TextEncoder().encode(text).length;
    if (size > MAX_PLUGIN_BYTES) throw new Error(`${plugin} tried to keep ${size} bytes; the limit is ${MAX_PLUGIN_BYTES}.`);
    await this.kv.put("plugins", plugin, text);
  }

  /** The settings kept, any missing one at its default; the defaults when none can be read. */
  async settings(): Promise<Settings> {
    try {
      const text = await this.kv.get("settings", "settings");
      return { ...DEFAULT_SETTINGS, ...(text === undefined ? {} : (JSON.parse(text) as Partial<Settings>)) };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  async setSettings(settings: Settings): Promise<void> {
    await this.kv.put("settings", "settings", JSON.stringify(settings));
  }

  /** The readers' shapes and the map name pictures kept, for the engine to start from. */
  async knowledge(): Promise<Kept> {
    const read = async (shelf: Shelf, key: string) => {
      try {
        // Shapes a reader dropped are kept as "", which starts it from nothing.
        return (await this.kv.get(shelf, key)) || null;
      } catch {
        return null;
      }
    };
    return {
      expBar: await read("knowledge", "expBar"),
      mesos: await read("knowledge", "mesos"),
      tooltipFont: await read("knowledge", "tooltipFont"),
      tooltipDismissed: await read("knowledge", "tooltipDismissed"),
      names: await read("names", "names"),
    };
  }

  /** Keeps a reader's shapes, or forgets them (`null`) when the reader dropped them. */
  async keep(reader: Reader, text: string | null): Promise<void> {
    await this.kv.put("knowledge", reader, text ?? "");
  }

  async keepNames(text: string): Promise<void> {
    await this.kv.put("names", "names", text);
  }

  /** The last price file downloaded, with its ETag; null before the first, or when it can't be read. */
  async priceFile(): Promise<{ text: string; etag: string | null } | null> {
    try {
      const text = await this.kv.get("prices", "file");
      if (!text) return null;
      return { text, etag: (await this.kv.get("prices", "etag")) || null };
    } catch {
      return null;
    }
  }

  /** Keeps a price file and its ETag for the next visit; an empty text forgets the copy kept. */
  async keepPriceFile(text: string, etag: string | null): Promise<void> {
    await this.kv.put("prices", "file", text);
    await this.kv.put("prices", "etag", etag ?? "");
  }

  /** Recently checked, newest first. */
  async priceRecent(): Promise<number[]> {
    try {
      const ids: unknown = JSON.parse((await this.kv.get("prices", "recent")) ?? "[]");
      return Array.isArray(ids) ? ids.filter((id): id is number => Number.isInteger(id)).slice(0, RECENT_MAX) : [];
    } catch {
      return [];
    }
  }

  async setPriceRecent(ids: number[]): Promise<void> {
    await this.kv.put("prices", "recent", JSON.stringify(ids.slice(0, RECENT_MAX)));
  }

  /** The map name pictures kept, by key, as the panel draws them. */
  async namePictures(): Promise<Record<string, { width: number; height: number; png: string }>> {
    try {
      const text = await this.kv.get("names", "names");
      if (text === undefined) return {};
      const saved = JSON.parse(text) as { names?: Record<string, { width: number; height: number; png: string }> };
      return saved.names ?? {};
    } catch {
      return {};
    }
  }
}

/** A store that lasts for this visit only. */
export function memory(): KeyValue {
  const shelves = new Map<string, string>();
  return {
    get: async (shelf, key) => shelves.get(`${shelf}/${key}`),
    put: async (shelf, key, value) => void shelves.set(`${shelf}/${key}`, value),
  };
}

/** IndexedDB's `mesovibe` database, one object store per shelf. Rejects where the browser won't keep data. */
function openIndexedDb(): Promise<KeyValue> {
  return new Promise((resolve, reject) => {
    // Version 2 added the prices shelf; an upgrade adds any shelf missing.
    const opening = indexedDB.open("mesovibe", 2);
    opening.onupgradeneeded = () => {
      for (const shelf of SHELVES) {
        if (!opening.result.objectStoreNames.contains(shelf)) opening.result.createObjectStore(shelf);
      }
    };
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const request = <T>(shelf: Shelf, mode: IDBTransactionMode, act: (store: IDBObjectStore) => IDBRequest<T>) =>
        new Promise<T>((done, fail) => {
          const asked = act(db.transaction(shelf, mode).objectStore(shelf));
          asked.onsuccess = () => done(asked.result);
          asked.onerror = () => fail(asked.error);
        });
      resolve({
        get: (shelf, key) => request(shelf, "readonly", (store) => store.get(key) as IDBRequest<string | undefined>),
        put: async (shelf, key, value) => void (await request(shelf, "readwrite", (store) => store.put(value, key))),
      });
    };
  });
}
