// The browser version's host: what the panel asks of the app, answered in the browser. The engine
// runs in a worker (./engine.ts) on the frames of the window the player shares (./share.ts), and
// what MesoVibe keeps goes to this browser's storage (./store.ts). Nothing leaves the browser.
//
// What only an app can do (the Dock, the overlays over the game, opening at login, updating itself)
// is switched off through `appInfo().features`, so the panel hides it rather than this host pretending.

import { type Event as GameEvent, SCHEMA_VERSION } from "@mesovibe/sdk";

import type {
  AppInfo,
  ChatLine,
  Features,
  GamePicture,
  Host,
  PriceStatus,
  Settings,
  Startup,
  Status,
  UpdateStatus,
} from "../ipc.js";
import { EngineClient } from "./engine.js";
import type { HostOut } from "./engine-messages.js";
import { feedOf } from "./feed.js";
import { lockWords, MOVED_KEY, takeLock, type Locks } from "./lock.js";
import { DISPLAY_MEDIA, placeOf, Sharing } from "./share.js";
import { Store } from "./store.js";

/** In the browser: none of what only the app can do. */
export const WEB_FEATURES: Features = { overlays: false, startup: false, updates: false, safeMode: false, privacySettings: false };

/** Why a method only the app has was called. */
const APP_ONLY = "Only the MesoVibe app can do that.";

/** The browser version's host, once this tab may read (./lock.ts). */
export async function connectWeb(): Promise<Host> {
  const locks = (navigator as Navigator & { locks?: Locks }).locks;
  const moved = () => {
    // Reloading stops this tab's engine and plugins before they save over the other tab's sessions.
    sessionStorage.setItem(MOVED_KEY, "1");
    location.reload();
  };
  if (!(await takeLock(locks, false, moved))) await waitForTakeover(locks, moved);
  sessionStorage.removeItem(MOVED_KEY);
  return webHost(await Store.open());
}

/** Says another tab reads, and waits for "Read here instead", which takes reading over. */
function waitForTakeover(locks: Locks | undefined, moved: () => void): Promise<void> {
  const root = document.getElementById("app")!;
  const words = document.createElement("p");
  words.textContent = lockWords(sessionStorage.getItem(MOVED_KEY) !== null);
  const take = document.createElement("button");
  take.type = "button";
  take.className = "button primary";
  take.dataset.key = "lock-take";
  take.textContent = "Read here instead";
  const page = document.createElement("div");
  page.className = "lock-page";
  page.setAttribute("role", "alert");
  page.append(words, take);
  root.replaceChildren(page);
  return new Promise((resolve) => {
    take.addEventListener("click", () => {
      take.disabled = true;
      void takeLock(locks, true, moved).then((held) => {
        if (!held) {
          take.disabled = false;
          return;
        }
        root.replaceChildren();
        resolve();
      });
    });
  });
}

function webHost(store: Store): Host {
  const statusHandlers: ((status: Status) => void)[] = [];
  const eventHandlers: ((event: GameEvent, atMs: number) => void)[] = [];
  const chatHandlers: ((lines: ChatLine[]) => void)[] = [];
  let names: Record<string, GamePicture> = {};
  void store.namePictures().then((kept) => (names = { ...kept, ...names }));

  const tick = (out: HostOut) => {
    sharing.status(out.status.state);
    for (const handler of statusHandlers) handler(out.status);
    for (const { atMs, event } of out.events) for (const handler of eventHandlers) handler(event, atMs);
    if (out.chat.length > 0) for (const handler of chatHandlers) handler(out.chat);
    if (out.names !== null) {
      const text = out.names;
      try {
        names = (JSON.parse(text) as { names?: Record<string, GamePicture> }).names ?? names;
      } catch {
        // Kept as it came; the panel keeps the pictures it had.
      }
      void store.keepNames(text).catch(() => {});
    }
    for (const { reader, text } of out.keep) {
      // Told only once kept, so shapes that couldn't be kept are handed over again later.
      void store.keep(reader, text).then(
        () => engine.kept(reader, text),
        () => {},
      );
    }
  };

  const engine = new EngineClient({
    spawn: () => new Worker(new URL("./engine-worker.ts", import.meta.url), { type: "module" }),
    kept: () => store.knowledge(),
    feed: feedOf,
    onTick: tick,
    onEnded: () => sharing.ended(),
    onStopped: (message) => sharing.stopped(message),
    now: () => Date.now(),
  });

  const sharing = new Sharing({
    place: placeOf(navigator.userAgent),
    supported: typeof navigator.mediaDevices?.getDisplayMedia === "function",
    kept: store.kept,
    ask: () => navigator.mediaDevices.getDisplayMedia(DISPLAY_MEDIA),
    now: () => Date.now(),
    shared: (stream) => {
      engine.shareWindow(stream);
      // Sharing again is the player's own retry after reading stopped.
      if (engine.isStopped) void engine.retry();
    },
    ended: () => engine.endShare(),
    retry: () => void engine.retry(),
  });

  void engine.start();

  let settings: Promise<Settings> = store.settings();
  const change = async (update: Partial<Settings>): Promise<Settings> => {
    const next = { ...(await settings), ...update };
    settings = Promise.resolve(next);
    await store.setSettings(next);
    return next;
  };
  const appOnly = () => Promise.reject(new Error(APP_ONLY));
  const info: AppInfo = { version: __MESOVIBE_VERSION__, os: "web", eventSchema: SCHEMA_VERSION, features: WEB_FEATURES };
  const startup: Startup = { on: false, problem: APP_ONLY };
  const updates: UpdateStatus = { state: "off", current: info.version, version: null, error: null, checkedAtMs: null };
  // Prices come to the browser in a later change; until then the tab has none to show.
  const prices: PriceStatus = { downloading: false, failed: false, updated: null, checkedAtMs: null };

  return {
    appInfo: () => Promise.resolve(info),
    settings: () => settings,
    startup: () => Promise.resolve(startup),
    setStartup: appOnly,
    setSafeMode: appOnly,
    retry: () => engine.retry(),
    // "What MesoVibe sees" comes to the browser in a later change.
    watch: () => Promise.resolve(),
    openPrivacySettings: appOnly,
    storageGet: (plugin) => store.pluginGet(plugin),
    storageSet: (plugin, value) => store.pluginSet(plugin, value),
    gameText: (keys) => Promise.resolve(Object.fromEntries(keys.filter((key) => key in names).map((key) => [key, names[key]!]))),
    setDisplay: appOnly,
    setLook: (look) => change({ look }),
    shareSummary: () => Promise.resolve(),
    onStatus: (handler) => Promise.resolve(statusHandlers.push(handler)),
    onGameEvent: (handler) => Promise.resolve(eventHandlers.push(handler)),
    onSnapshot: () => Promise.resolve(),
    chatHistory: () => engine.chatHistory(),
    onChat: (handler) => Promise.resolve(chatHandlers.push(handler)),
    setChatOverlay: appOnly,
    updateStatus: () => Promise.resolve(updates),
    onUpdateStatus: () => Promise.resolve(),
    checkForUpdates: appOnly,
    installUpdate: appOnly,
    priceStatus: () => Promise.resolve(prices),
    onPriceStatus: () => Promise.resolve(),
    priceSearch: () => Promise.resolve({ rows: [], total: 0 }),
    priceItem: () => Promise.resolve(null),
    priceRows: () => Promise.resolve([]),
    priceMovers: () => Promise.resolve({ up: [], down: [] }),
    priceRecent: () => Promise.resolve([]),
    setPriceRecent: () => Promise.resolve(),
    setPriceWorld: (world) => change({ priceWorld: world }),
    setPriceLabel: (on) => change({ priceLabel: on }),
    onPricePointed: () => Promise.resolve(),
    teachTooltipName: () => Promise.resolve(),
    openPricePage: appOnly,
    share: { onHelp: (handler) => sharing.onHelp(handler) },
  };
}
