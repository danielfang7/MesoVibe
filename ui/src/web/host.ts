// The browser version's host: what the panel asks of the app, answered in the browser. The engine
// runs in a worker (./engine.ts) on the frames of the window the player shares (./share.ts), and
// what MesoVibe keeps goes to this browser's storage (./store.ts). Nothing leaves the browser; the
// only request is the price file from the page's own site (./prices.ts).
//
// What only an app can do (the Dock, the overlays over the game, opening at login, updating itself)
// is switched off through `appInfo().features`, so the panel hides it rather than this host pretending.
// The mini-HUD comes as a pop-out window instead (./pip.ts), where the browser has one.

import { type Event as GameEvent, SCHEMA_VERSION } from "@mesovibe/sdk";

import type {
  AppInfo,
  ChatLine,
  Features,
  GamePicture,
  Host,
  Pointed,
  PriceDetail,
  PriceMovers,
  PriceRow,
  PriceSearch,
  PriceStatus,
  Settings,
  Startup,
  Status,
  UpdateStatus,
} from "../ipc.js";
import { hudSummary } from "../ipc.js";
import { EngineClient } from "./engine.js";
import type { HostOut } from "./engine-messages.js";
import { feedOf } from "./feed.js";
import { lockWords, MOVED_KEY, takeLock, type Locks } from "./lock.js";
import { type PictureInPicture, PopOut } from "./pip.js";
import { fetchPrices, PriceDownloads, SPREAD_MS } from "./prices.js";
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
  const priceHandlers: ((status: PriceStatus) => void)[] = [];
  const pointedHandlers: ((pointed: Pointed) => void)[] = [];
  const snapshotHandlers: ((png: string) => void)[] = [];
  let names: Record<string, GamePicture> = {};
  const pip = (window as Window & { documentPictureInPicture?: PictureInPicture }).documentPictureInPicture;
  const popOut = pip === undefined ? null : new PopOut(pip);
  void store.namePictures().then((kept) => (names = { ...kept, ...names }));

  const tick = (out: HostOut) => {
    sharing.status(out.status.state);
    for (const handler of statusHandlers) handler(out.status);
    popOut?.heardStatus(out.status);
    popOut?.heardLabel(out.label, out.status.atMs);
    for (const { atMs, event } of out.events) for (const handler of eventHandlers) handler(event, atMs);
    if (out.chat.length > 0) for (const handler of chatHandlers) handler(out.chat);
    if (out.pointed !== null) for (const handler of pointedHandlers) handler(out.pointed);
    if (out.snapshot !== null) for (const handler of snapshotHandlers) handler(out.snapshot);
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
      // Told only once kept, so learning that couldn't be kept is handed over again later.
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

  const downloads = new PriceDownloads({
    fetch: fetchPrices,
    load: () => store.priceFile(),
    save: (text, etag) => store.keepPriceFile(text, etag),
    read: (text) => engine.readPrices(text),
    now: () => Date.now(),
    wait: (ms, then) => void setTimeout(then, ms),
    spread: () => Math.floor(Math.random() * (SPREAD_MS + 1)),
    onStatus: (status) => {
      for (const handler of priceHandlers) handler(status);
    },
  });

  let settings: Promise<Settings> = store.settings();
  void settings.then((s) => engine.setPriceSettings(s.priceLabel, s.priceWorld));
  // The copy of the prices kept goes to the engine once it runs.
  void engine.start().then(() => downloads.start());
  const change = async (update: Partial<Settings>): Promise<Settings> => {
    const next = { ...(await settings), ...update };
    settings = Promise.resolve(next);
    engine.setPriceSettings(next.priceLabel, next.priceWorld);
    await store.setSettings(next);
    return next;
  };
  const appOnly = () => Promise.reject(new Error(APP_ONLY));
  const info: AppInfo = { version: __MESOVIBE_VERSION__, os: "web", eventSchema: SCHEMA_VERSION, features: WEB_FEATURES };
  const startup: Startup = { on: false, problem: APP_ONLY };
  const updates: UpdateStatus = { state: "off", current: info.version, version: null, error: null, checkedAtMs: null };

  return {
    appInfo: () => Promise.resolve(info),
    settings: () => settings,
    startup: () => Promise.resolve(startup),
    setStartup: appOnly,
    setSafeMode: appOnly,
    retry: () => engine.retry(),
    watch: (on) => Promise.resolve(engine.watch(on)),
    openPrivacySettings: appOnly,
    storageGet: (plugin) => store.pluginGet(plugin),
    storageSet: (plugin, value) => store.pluginSet(plugin, value),
    gameText: (keys) => Promise.resolve(Object.fromEntries(keys.filter((key) => key in names).map((key) => [key, names[key]!]))),
    setDisplay: appOnly,
    setLook: (look) => change({ look }),
    shareSummary: (summary) => Promise.resolve(popOut?.heardSummary(summary === null ? null : hudSummary(summary))),
    onStatus: (handler) => Promise.resolve(statusHandlers.push(handler)),
    onGameEvent: (handler) => Promise.resolve(eventHandlers.push(handler)),
    onSnapshot: (handler) => Promise.resolve(snapshotHandlers.push(handler)),
    chatHistory: () => engine.chatHistory(),
    onChat: (handler) => Promise.resolve(chatHandlers.push(handler)),
    setChatOverlay: appOnly,
    updateStatus: () => Promise.resolve(updates),
    onUpdateStatus: () => Promise.resolve(),
    checkForUpdates: appOnly,
    installUpdate: appOnly,
    priceStatus: () => Promise.resolve(downloads.status),
    onPriceStatus: (handler) => Promise.resolve(priceHandlers.push(handler)),
    // Answered by the engine; with none running (it's restarting), as with no prices yet.
    priceSearch: async (query, world) => ((await engine.ask({ kind: "search", query, world })) as PriceSearch | null) ?? { rows: [], total: 0 },
    priceItem: async (id, world) => ((await engine.ask({ kind: "item", id, world })) as PriceDetail | null) ?? null,
    priceRows: async (ids, world) => ((await engine.ask({ kind: "rows", ids, world })) as PriceRow[] | null) ?? [],
    priceMovers: async (world) => ((await engine.ask({ kind: "movers", world })) as PriceMovers | null) ?? { up: [], down: [] },
    priceRecent: () => store.priceRecent(),
    setPriceRecent: (ids) => store.setPriceRecent(ids),
    setPriceWorld: (world) => change({ priceWorld: world }),
    setPriceLabel: (on) => change({ priceLabel: on }),
    onPricePointed: (handler) => Promise.resolve(pointedHandlers.push(handler)),
    teachTooltipName: (token, name) => Promise.resolve(engine.teach(token, name)),
    teachLevel: (level) => Promise.resolve(engine.teachLevel(level)),
    openPricePage: async (id, world) => {
      const url = (await engine.ask({ kind: "page", id, world })) as string | null;
      if (url === null) throw new Error("Cozy Markets has no page for this item.");
      window.open(url, "_blank", "noopener,noreferrer");
    },
    share: { onHelp: (handler) => sharing.onHelp(handler) },
    ...(popOut === null
      ? {}
      : { popOut: { open: () => popOut.open(), close: () => popOut.close(), onChange: (handler) => popOut.onChange(handler) } }),
  };
}
