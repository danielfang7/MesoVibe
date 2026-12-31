// The panel's, the mini-HUD's and the chat overlay's only ways to talk to the host: the
// allow-listed commands and events each window may use (app/capabilities/). In a development browser
// session with `?mock=<scenario>` in the URL, a scripted stand-in plays the host instead
// (./mock.ts), so every state can be looked at without the game. Release builds leave it out.
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { Event as GameEvent, HpMpState, MesoState, QuickSlotState, SessionSummary } from "@mesovibe/sdk";

/** A corner of the game area, for the mini-HUD (app/src/dock.rs). */
export type Corner = "top-left" | "top-right" | "bottom-left" | "bottom-right";

/** The chat types the Chat Hub splits out (engine/src/recognizers/chat.rs). */
export type ChatChannel = "whisper" | "party" | "friend";

export interface ChatChannels {
  whisper: boolean;
  party: boolean;
  friend: boolean;
}

/** A text color for each chat type over the game, as `#rrggbb` (app/src/store.rs). */
export interface ChatColors {
  whisper: string;
  party: string;
  friend: string;
}

/** Where the chat overlay sits: on the game's chat box, or in a box at the game's right or left edge (app/src/dock.rs). */
export type ChatPosition = "above-chat" | "right" | "left";

/** What the chat overlay shows: the chat types, the color of each, and where it sits. */
export interface ChatOverlayChoice {
  channels: ChatChannels;
  colors: ChatColors;
  position: ChatPosition;
}

/** One whisper, party or friend line, as a picture of its text (host/src/chat.rs). */
export interface ChatLine {
  id: number;
  channel: ChatChannel;
  atMs: number;
  /** The indented rest of the line before it. */
  continues: boolean;
  /** How often the reader had lost track of the chat box by then; a change means lines may be missing. */
  gaps: number;
  width: number;
  height: number;
  /** A PNG data URL whose alpha is the text. */
  png: string;
  /** Each word's columns, [from, to). */
  words: [number, number][];
}

/** A world's Free Market: each has its own prices (host/src/prices.rs). */
export type World = "windia" | "zenith";

/** Where the Free Market prices stand (app/src/prices.rs). */
export interface PriceStatus {
  /** A download is under way. */
  downloading: boolean;
  /** The last download failed: offline, or the price service down. */
  failed: boolean;
  /** When Cozy last updated each world's prices in the copy kept, as ISO times; null before the first download. */
  updated: { windia: string; zenith: string } | null;
  /** When the price service last answered, in ms since the epoch. */
  checkedAtMs: number | null;
}

/** One item in a list of prices. */
export interface PriceRow {
  id: number;
  /** The game's own name for it. */
  name: string;
  /** "Men's" or "Women's", for an item the game names the same for both. */
  gender: string | null;
  /** The usual Free Market price; null when Cozy has none. */
  usual: number | null;
  /** The change over the week, as a fraction. */
  change: number | null;
  /** What an NPC shop pays for one. */
  npc: number | null;
}

export interface PriceSearch {
  rows: PriceRow[];
  /** How many items matched in all. */
  total: number;
}

export interface PriceMovers {
  up: PriceRow[];
  down: PriceRow[];
}

/** Everything the item detail shows. */
export interface PriceDetail extends PriceRow {
  low7d: number | null;
  high7d: number | null;
  sales: number | null;
  listings: number | null;
  /** It can't be traded, so it never has a Free Market price. */
  untradeable: boolean;
  /** The usual price on each of `historyDays` (YYYY-MM-DD, UTC), oldest first. */
  history: (number | null)[];
  historyDays: string[];
  /** Cozy has a page for it. */
  page: boolean;
}

/** How the panel and the mini-HUD look (Settings). */
export type Look = "light" | "dark";

export interface Settings {
  /** MesoVibe's first start on this computer is done. */
  firstRunDone: boolean;
  /** Light or Dark; null on an install set up before there was a choice and none picked since. */
  look: Look | null;
  safeMode: boolean;
  /** Stay beside the game: docked beside it, or the mini-HUD. */
  dock: boolean;
  /** The mini-HUD may sit over the game when the panel has no room. */
  miniHud: boolean;
  miniHudCorner: Corner;
  /** The chat overlay: the latest whisper, party and friend lines over the game. */
  chatOverlay: boolean;
  chatOverlayChannels: ChatChannels;
  chatOverlayColors: ChatColors;
  chatOverlayPosition: ChatPosition;
  /** The world whose Free Market prices the Prices tab and the price label show. */
  priceWorld: World;
  /** "Item prices": the price label over the game. */
  priceLabel: boolean;
}

/** What an equip's tooltip shows of its copy (engine/src/recognizers/tooltip.rs, `Stats`). */
export type CopyStats = "plain" | "scrolled" | "above" | "below" | "mixed";

/** What the price label says of the item the player points at (host/src/prices.rs, `LabelView`). */
export interface LabelSays {
  /** The item's name, for the pop-out: over the game, the label is under the tooltip that says it. */
  name?: string;
  /** The usual Free Market price, or none: then `npc` stands in, with "No Free Market price".
   * Absent, with the rest of the price, while the card says the name is being learned. */
  usual?: number | null;
  change?: number | null;
  npc?: number | null;
  /** The world's name, for the credit row. */
  world?: string;
  /** When old prices were last updated: the figures turn muted and the credit row dates them. */
  oldSinceMs?: number | null;
  /** This copy can't be traded: the price is muted and says "Untradable". */
  untradable?: boolean;
  /** How this copy differs from a plain one, which the usual price is for: scrolled, or stats
   * above or below the item's base, or both. Anything but "plain" mutes the price and says so. */
  stats?: CopyStats;
  /** The name's letters are still being learned; `pick`: the Prices tab can teach it. */
  learning: { pick: boolean } | null;
}

/** What the price label over the game is told: what it says, and its place (app/src/label.rs). */
export interface LabelShown extends LabelSays {
  /** The card's width and the room left of it in the window, in pixels. */
  cardWidth: number;
  cardLeft: number;
}

/** One item a name being learned could be. */
export interface Candidate {
  name: string;
  ids: number[];
}

/** What the player points at in game: the items named, or a name being learned that the Prices tab
 * can teach (its token goes back with the answer). */
export interface Pointed {
  ids: number[];
  stuck: { token: number; candidates: Candidate[] } | null;
}

/** "Open with MapleStory Classic": the OS login item (app/src/presence.rs). */
export interface Startup {
  /** MesoVibe opens at login and waits for the game. */
  on: boolean;
  /** Why it can't be turned on from where MesoVibe is now, in words the player can act on. */
  problem: string | null;
}

/** Where updating stands (app/src/updater.rs). */
export type UpdateState = "idle" | "checking" | "upToDate" | "downloading" | "ready" | "installing" | "failed" | "off";

export interface UpdateStatus {
  state: UpdateState;
  /** This copy's version. */
  current: string;
  /** The new version while it downloads, is ready or installs. */
  version: string | null;
  /** Why the last look failed, in words the player can act on. */
  error: string | null;
  /** When GitHub last answered a look, in ms since the epoch. */
  checkedAtMs: number | null;
}

export interface Display {
  dock: boolean;
  miniHud: boolean;
  corner: Corner;
}

/** A picture of a game name, white with the text as alpha, drawn as a mask in the text color. */
export interface GamePicture {
  width: number;
  height: number;
  /** `data:image/png;base64,...` */
  png: string;
}

/** What the mini-HUD shows of the session: part of the panel's SessionSummary. */
export interface HudSummary {
  /** Session EXP per hour: the card's quieter row, and the rate its time to level is at. */
  expPerHour: number | null;
  /** EXP per hour over the last 5 minutes of play; null before a rate means anything, or with no
   * gain in those 5 minutes. Absent from an older panel. */
  recentExpPerHour?: number | null;
  /** EXP gained this session; absent from an older panel. */
  expGained?: number;
  level: number | null;
  pctHundredths: number | null;
  /** Minutes to the next level at the session's EXP per hour, as the panel shows it; null when
   * unknown. */
  minutesToLevel: number | null;
  /** Mesos picked up per hour, from the meso totals read. */
  lootPerHour: number | null;
  /** Until when the session just ended counts sales at a shop; absent or null when none waits. */
  closeOutBy?: number | null;
  /** Ask for the inventory: no meso total read this session, or only an old one; absent from an older panel. */
  askForMesos?: boolean;
  /** A meso total was read this session, so the ask is a reminder; absent from an older panel. */
  mesosRead?: boolean;
  /** The session is paused, by the player or on its own; absent from an older panel. */
  paused?: boolean;
  /** It paused on its own, after a minute with no EXP. */
  autoPaused?: boolean;
  /** Mesos spent on potions per hour, once some were counted; absent from an older panel. */
  potCostPerHour?: number | null;
  /** Potions can be counted but none has been: ask for the pet's potions in a quick slot. */
  potsUncounted?: boolean;
}

export interface AppInfo {
  version: string;
  os: string;
  eventSchema: number;
  /** What this host can do; absent, all of it (the app). The browser version leaves out what only an app can do. */
  features?: Features;
}

/** Parts of the panel that only some hosts can offer. */
export interface Features {
  /** The Dock beside the game, the mini-HUD and the chat overlay and price label over it. */
  overlays: boolean;
  /** Opening with the game at login. */
  startup: boolean;
  /** Updating itself. */
  updates: boolean;
  /** Safe mode: capture off. In a browser, not sharing is the same thing. */
  safeMode: boolean;
  /** Opening the system's privacy settings. */
  privacySettings: boolean;
}

/** What the status strip says about sharing the game window in a browser, with the button that comes next. */
export interface ShareHelp {
  /** A few words for the strip; null leaves the panel's own. */
  text: string | null;
  /** The headline over it in the Session view, when it says more than `text`. */
  title?: string;
  tone: "idle" | "warn" | "danger";
  /** More lines under it. */
  body: string[];
  actions: { label: string; key: string; primary: boolean; act: () => void }[];
}

export type State = "off" | "no_game" | "capturing" | "paused" | "blocked";

export interface Reading {
  level: number | null;
  /** Late in a level the HUD shows only the percent: then worked out from it (`expShown` false),
   * or `null` when the level's EXP needed isn't known. */
  exp: number | null;
  expShown: boolean;
  pctHundredths: number;
  needed: number | null;
  confirmed: boolean;
}

/** What the engine saw and did on its last tick (host/src/status.rs). */
export interface Status {
  reading: boolean;
  state: State;
  game: { width: number; height: number; scale: number } | null;
  /** The game window covers its whole display (Full Screen). */
  fullScreen: boolean;
  exp: Reading | null;
  unreadable: string | null;
  error: string | null;
  /** The chat box this tick, while capturing. */
  chat: "reading" | "not_found" | "scrolled_back" | "unsupported" | null;
  calibration: "learning" | "provisional" | "confirmed";
  /**
   * `ask` while the EXP bar shows only the percent and the level tiles aren't known yet, so the
   * strip asks for the player's level; `not_seen` or `mismatch` while it asks again because the
   * last answer wasn't taken.
   */
  askLevel: "ask" | "not_seen" | "mismatch" | null;
  stale: boolean;
  /** The HP and MP numbers this tick, when they were read. */
  hpMp: { hp: number; maxHp: number; mp: number; maxMp: number } | null;
  /** How the HP and MP numbers are being read. */
  hpMpState: HpMpState;
  /** While `missing_digits`: the digits the EXP field hasn't shown yet ("7", "045"); the one the numbers wait for is among them. */
  hpMpMissing: string | null;
  /** The map the player is on: null before one settled; no key when its name can't be read. */
  map: { key: string | null } | null;
  /** How the meso total in the inventory, shop and storage windows is read; null while reading is off. */
  mesos: MesoState | null;
  /** How the quick slots are read; null while reading is off. */
  slots: QuickSlotState | null;
  /** How item tooltips are read for the price label: learning the game's letters, or reading;
   * null (or absent) while the label or reading is off. */
  tooltips?: "learning" | "reading" | null;
  atMs: number;
}

export interface Host {
  appInfo(): Promise<AppInfo>;
  settings(): Promise<Settings>;
  startup(): Promise<Startup>;
  /** Turns the login item on or off; rejects with the reason when it can't. */
  setStartup(on: boolean): Promise<Startup>;
  setSafeMode(on: boolean): Promise<Settings>;
  retry(): Promise<void>;
  watch(on: boolean): Promise<void>;
  openPrivacySettings(): Promise<void>;
  storageGet(plugin: string): Promise<unknown>;
  storageSet(plugin: string, value: unknown): Promise<void>;
  /** Pictures of game names by key; a key with none kept is left out. */
  gameText(keys: string[]): Promise<Record<string, GamePicture>>;
  setDisplay(display: Display): Promise<Settings>;
  /** Saves the look and passes it on to the mini-HUD. */
  setLook(look: Look): Promise<Settings>;
  /** Passes the session strip's summary on to the mini-HUD. */
  shareSummary(summary: SessionSummary | null): Promise<void>;
  onStatus(handler: (status: Status) => void): Promise<unknown>;
  onGameEvent(handler: (event: GameEvent, atMs: number) => void): Promise<unknown>;
  onSnapshot(handler: (png: string) => void): Promise<unknown>;
  /** The Chat Hub's lines so far this run. */
  chatHistory(): Promise<ChatLine[]>;
  onChat(handler: (lines: ChatLine[]) => void): Promise<unknown>;
  setChatOverlay(on: boolean, channels: ChatChannels, colors: ChatColors, position: ChatPosition): Promise<Settings>;
  updateStatus(): Promise<UpdateStatus>;
  onUpdateStatus(handler: (status: UpdateStatus) => void): Promise<unknown>;
  /** "Check now": a look at GitHub at once. */
  checkForUpdates(): Promise<void>;
  /** "Restart": installs the ready update and restarts; rejects with the reason when it can't. */
  installUpdate(): Promise<void>;
  priceStatus(): Promise<PriceStatus>;
  onPriceStatus(handler: (status: PriceStatus) => void): Promise<unknown>;
  /** "Find an item": the game's items whose names fit, best first, with their prices in `world`. */
  priceSearch(query: string, world: World): Promise<PriceSearch>;
  /** One item's detail; null when the game has no such item. */
  priceItem(id: number, world: World): Promise<PriceDetail | null>;
  /** Rows for these items, in this order. */
  priceRows(ids: number[], world: World): Promise<PriceRow[]>;
  priceMovers(world: World): Promise<PriceMovers>;
  /** Recently checked, newest first, kept on this computer. */
  priceRecent(): Promise<number[]>;
  setPriceRecent(ids: number[]): Promise<void>;
  setPriceWorld(world: World): Promise<Settings>;
  /** "Item prices" on or off. */
  setPriceLabel(on: boolean): Promise<Settings>;
  /** The item the player points at in game (a few when the game names them alike). */
  onPricePointed(handler: (pointed: Pointed) => void): Promise<unknown>;
  /** The answer to "Which item is this?": the item's name, or `null` for "None of these". */
  teachTooltipName(token: number, name: string | null): Promise<void>;
  /** The level the player typed when the strip asked for it; the next status says if it was taken. */
  teachLevel(level: number): Promise<void>;
  /** Opens the item's page on Cozy Markets, or with no item Cozy's front page, in the browser. */
  openPricePage(id: number | null, world: World): Promise<void>;
  /** In a browser: sharing the game window, which the status strip asks for and explains. */
  share?: { onHelp(handler: (help: ShareHelp | null) => void): void };
  /** In a browser that can: the mini-HUD in a small window that stays on top of the game. */
  popOut?: PopOutHost;
}

/** The browser version's pop-out mini-HUD. */
export interface PopOutHost {
  /** Opens it, from a press of the player's; rejects with the browser's reason when it can't. */
  open(): Promise<void>;
  close(): void;
  /** Called with true once it opens, and false once it closes, however it closed. */
  onChange(handler: (open: boolean) => void): void;
}

/**
 * Listens for `event` when it's sent to this window or to every window. Tauri's plain `listen`
 * also hears events sent only to another window, so chat lines sent to the panel and to the chat
 * overlay arrived twice in each.
 */
function hear<T>(event: string, handler: (payload: T) => void): Promise<unknown> {
  return getCurrentWebviewWindow().listen<T>(event, (message) => handler(message.payload));
}

const tauri: Host = {
  appInfo: () => invoke<AppInfo>("app_info"),
  settings: () => invoke<Settings>("get_settings"),
  startup: () => invoke<Startup>("get_startup"),
  setStartup: (on) => invoke<Startup>("set_startup", { on }),
  setSafeMode: (on) => invoke<Settings>("set_safe_mode", { on }),
  retry: () => invoke<void>("retry_capture"),
  watch: (on) => invoke<void>("watch_capture", { on }),
  openPrivacySettings: () => invoke<void>("open_privacy_settings"),
  storageGet: (plugin) => invoke<unknown>("plugin_storage_get", { plugin }),
  gameText: (keys) => invoke<Record<string, GamePicture>>("game_text", { keys }),
  storageSet: (plugin, value) => invoke<void>("plugin_storage_set", { plugin, value }),
  setDisplay: ({ dock, miniHud, corner }) => invoke<Settings>("set_display", { dock, miniHud, corner }),
  setLook: (look) => invoke<Settings>("set_look", { look }),
  shareSummary: (summary) => invoke<void>("share_summary", { summary: summary === null ? null : hudSummary(summary) }),
  onStatus: (handler) => hear<Status>("engine://status", handler),
  onGameEvent: (handler) => hear<{ atMs: number; event: GameEvent }>("engine://event", ({ event, atMs }) => handler(event, atMs)),
  onSnapshot: (handler) => hear<string>("engine://snapshot", handler),
  chatHistory: () => invoke<ChatLine[]>("chat_history"),
  onChat: (handler) => hear<ChatLine[]>("engine://chat", handler),
  setChatOverlay: (on, channels, colors, position) => invoke<Settings>("set_chat_overlay", { on, channels, colors, position }),
  updateStatus: () => invoke<UpdateStatus>("update_status"),
  onUpdateStatus: (handler) => hear<UpdateStatus>("updates://status", handler),
  checkForUpdates: () => invoke<void>("check_for_updates"),
  installUpdate: () => invoke<void>("install_update"),
  priceStatus: () => invoke<PriceStatus>("price_status"),
  onPriceStatus: (handler) => hear<PriceStatus>("prices://status", handler),
  priceSearch: (query, world) => invoke<PriceSearch>("price_search", { query, world }),
  priceItem: (id, world) => invoke<PriceDetail | null>("price_item", { id, world }),
  priceRows: (ids, world) => invoke<PriceRow[]>("price_rows", { ids, world }),
  priceMovers: (world) => invoke<PriceMovers>("price_movers", { world }),
  priceRecent: () => invoke<number[]>("price_recent"),
  setPriceRecent: (ids) => invoke<void>("set_price_recent", { ids }),
  setPriceWorld: (world) => invoke<Settings>("set_price_world", { world }),
  setPriceLabel: (on) => invoke<Settings>("set_price_label", { on }),
  onPricePointed: (handler) => hear<Pointed>("prices://pointed", handler),
  teachTooltipName: (token, name) => invoke<void>("teach_tooltip_name", { token, name }),
  teachLevel: (level) => invoke<void>("teach_level", { level }),
  openPricePage: (id, world) => invoke<void>("open_price_page", { id, world }),
};

/** Only what the mini-HUD shows, in the shape the host checks. */
export function hudSummary(summary: SessionSummary): HudSummary {
  const whole = (n: number | null) => (n === null ? null : Math.round(n));
  const recent = summary.recentExpPerHour;
  return {
    expPerHour: summary.expPerHour,
    recentExpPerHour: recent,
    expGained: summary.expGained,
    level: whole(summary.level),
    pctHundredths: whole(summary.pctHundredths),
    // At the session's EXP per hour, as in the panel, so the card and the panel always give the same
    // time; a slow 5 minutes doesn't swing it.
    minutesToLevel: summary.minutesToLevel,
    lootPerHour: summary.lootPerHour,
    closeOutBy: summary.closeOutBy,
    askForMesos: summary.askForMesos,
    mesosRead: summary.mesosRead ?? false,
    paused: summary.paused,
    autoPaused: summary.autoPaused,
    potCostPerHour: summary.potCostPerHour ?? null,
    potsUncounted: summary.potsUncounted ?? false,
  };
}

/** The mini-HUD's host: it listens and asks for the latest summary and the look, nothing else. */
export interface HudHost {
  latestSummary(): Promise<HudSummary | null>;
  /** The panel's look, for a card that has just opened. */
  look(): Promise<Look>;
  onStatus(handler: (status: Status) => void): Promise<unknown>;
  onSummary(handler: (summary: HudSummary | null) => void): Promise<unknown>;
  /** The player picked another look in the panel. */
  onLook(handler: (look: Look) => void): Promise<unknown>;
}

const tauriHud: HudHost = {
  latestSummary: () => invoke<HudSummary | null>("hud_summary"),
  look: () => invoke<Look>("hud_look"),
  // A call, not the panel host's method itself, so the browser page's build, which never opens
  // this window, can leave the app's host out.
  onStatus: (handler) => tauri.onStatus(handler),
  onSummary: (handler) => hear<HudSummary | null>("hud://summary", handler),
  onLook: (handler) => hear<Look>("look://changed", handler),
};

/** The chat overlay's host: it reads the settings and the lines so far, and listens. */
export interface ChatHost {
  settings(): Promise<Settings>;
  chatHistory(): Promise<ChatLine[]>;
  onChat(handler: (lines: ChatLine[]) => void): Promise<unknown>;
  /** The player changed which chat types show, or their colors. */
  onChoice(handler: (choice: ChatOverlayChoice) => void): Promise<unknown>;
}

const tauriChat: ChatHost = {
  settings: () => tauri.settings(),
  chatHistory: () => tauri.chatHistory(),
  onChat: (handler) => tauri.onChat(handler),
  onChoice: (handler) => hear<ChatOverlayChoice>("chat://overlay", handler),
};

/** The price label's host: it only listens for what to say. */
export interface LabelHost {
  onView(handler: (view: LabelShown) => void): Promise<unknown>;
}

const tauriLabel: LabelHost = {
  onView: (handler) => hear<LabelShown>("label://view", handler),
};

/** The development stand-in's scenario, when the URL asks for one outside the app. */
function mockScenario(): string | null {
  if ("__TAURI_INTERNALS__" in window) return null;
  return new URLSearchParams(location.search).get("mock");
}

// Each `import.meta.env.DEV` check stays inline, so release builds drop the stand-in entirely.

/** The host to use: the real one, or in development the stand-in when the URL asks for it. */
export async function connect(): Promise<Host> {
  // The stand-in first, so the browser version's page can be laid out with its sessions too
  // (`pnpm dev:web`, then web.html?mock=...).
  if (import.meta.env.DEV) {
    const scenario = mockScenario();
    if (scenario !== null) return (await import("./mock.js")).mockHost(scenario);
  }
  // The browser version's host. Decided when building, so the app never carries it and the
  // browser page never carries the app's.
  if (import.meta.env.MODE === "web") return (await import("./web/host.js")).connectWeb();
  return tauri;
}

/** The mini-HUD's host, real or (in development) the stand-in. */
export async function connectHud(): Promise<HudHost> {
  if (import.meta.env.DEV) {
    const scenario = mockScenario();
    if (scenario !== null) return (await import("./mock.js")).mockHudHost(scenario);
  }
  return tauriHud;
}

/** The price label's host, real or (in development) the stand-in. */
export async function connectLabel(): Promise<LabelHost> {
  if (import.meta.env.DEV) {
    const scenario = mockScenario();
    if (scenario !== null) return (await import("./mock.js")).mockLabelHost(scenario);
  }
  return tauriLabel;
}

/** The chat overlay's host, real or (in development) the stand-in. */
export async function connectChat(): Promise<ChatHost> {
  if (import.meta.env.DEV) {
    const scenario = mockScenario();
    if (scenario !== null) return (await import("./mock.js")).mockChatHost(scenario);
  }
  return tauriChat;
}
