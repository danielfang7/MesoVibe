// The side panel: the session strip (the reading's status, Pause, Reset and End, and notices) over
// one view, beside the rail. The Session view is drawn here from the Session Tracker's summary: the
// map, the recent pace and time to level, the session's own rate and EXP, then its mesos. Then the
// History, Prices, Chat, Settings and "What MesoVibe sees" views. Every word on screen is a text
// node, never parsed HTML.
import { formatCompact, formatDigits, formatExpRate, formatMinutes, formatPercent } from "@mesovibe/sdk";
import type { CaptureState, SessionBooks, SessionSummary, ViewNode } from "@mesovibe/sdk";

import { netCell, potionsShort } from "./books.js";
import { CHANNEL_NAME, clockTime, messageText, messages } from "./chatlines.js";
import { darkWatch, fullScreenWatch } from "./dark.js";
import { append, h, icon, replace } from "./dom.js";
import type { IconName } from "./dom.js";
import { connect } from "./ipc.js";
import type { AppInfo, ChatChannel, ChatChannels, ChatColors, ChatLine, ChatPosition, Corner, Display, Features, Host, Look, PopOutHost, Settings, ShareHelp, Startup, Status, UpdateStatus, World } from "./ipc.js";
import { applyLook, shownLook } from "./look.js";
import { PluginHost, confirmDialog, fill, namePicture, renderView } from "./plugins.js";
import type { Folds } from "./plugins.js";
import { redrawsBetweenPresses } from "./press.js";
import { PricesTab, WORLDS } from "./prices.js";
import { readersOf } from "./readers.js";

type ViewName = "session" | "loot" | "prices" | "chat" | "sees" | "settings";

/** Each view's name and icon, in the rail and over the view. */
const VIEWS: Record<ViewName, [string, IconName]> = {
  session: ["Session", "session"],
  loot: ["History", "history"],
  prices: ["Prices", "prices"],
  chat: ["Chat", "chat"],
  settings: ["Settings", "settings"],
  sees: ["What MesoVibe sees", "sees"],
};

const WEB = import.meta.env.MODE === "web";

const CHANNELS: ChatChannel[] = ["whisper", "party", "friend"];
const TAB_NAME: Record<ChatChannel, string> = { whisper: "Whispers", party: "Party", friend: "Friends" };
const NO_LINES: Record<ChatChannel, string> = {
  whisper: "No whispers yet",
  party: "No party chat yet",
  friend: "No friend chat yet",
};
/** Lines the panel keeps, like the host's log (host/src/chat.rs). */
const KEEP_LINES = 1000;
/** The colors chat over the game can take, named, so a color is never the only sign of a choice. */
const CHAT_COLORS: [string, string][] = [
  ["#00ffff", "Cyan"],
  ["#ffffff", "White"],
  ["#ffff00", "Yellow"],
  ["#66ff66", "Green"],
  ["#ff88cc", "Pink"],
  ["#ffaa44", "Orange"],
];

/** Where chat over the game can sit, named for the picker, in their order across the game. */
const CHAT_POSITIONS: [ChatPosition, string][] = [
  ["left", "Left"],
  ["above-chat", "Above chat"],
  ["right", "Right"],
];

const LOOKS: [Look, string][] = [
  ["light", "Light"],
  ["dark", "Dark"],
];

/** How long "Light look on." stays after the one-time line's Try it. */
const LOOK_ON_MS = 10_000;

const CORNERS: [Corner, string][] = [
  ["top-left", "Top left"],
  ["top-right", "Top right"],
  ["bottom-left", "Bottom left"],
  ["bottom-right", "Bottom right"],
];

/** How long a notice like "Session reset." stays, with its Undo. */
const NOTICE_MS = 10_000;
/** How long after End or Reset its notice may still take keyboard focus for Undo. */
const FOCUS_UNDO_MS = 2_000;
/** After this long without a reading, values dim and say how old they are. */
const STALE_MS = 15_000;

const root = document.getElementById("app") as HTMLElement;
/** The host, real or (in development) the stand-in. */
let host: Host;

function button(label: string, onClick: () => void, style: "primary" | "secondary" = "secondary", key?: string) {
  return h("button", { class: `button ${style}`, attrs: { type: "button", "data-key": key }, on: { click: onClick } }, label);
}

function toggle(label: string, on: boolean, onChange: (on: boolean) => void, key: string, disabled = false) {
  return h(
    "button",
    {
      class: "switch",
      attrs: { type: "button", role: "switch", "aria-checked": on ? "true" : "false", "data-key": key, disabled },
      on: { click: () => onChange(!on) },
    },
    h("span", { class: "switch-label" }, label),
    h("span", { class: "switch-track", attrs: { "aria-hidden": "true" } }, h("span", { class: "switch-knob" })),
  );
}

let hints = 0;
/**
 * A control with its explanation in a hint that shows while the pointer is on it or it has
 * keyboard focus, so Settings reads as a short list of names. Screen readers hear the hint as the
 * control's description. Anything the player must act on, like why a switch is off, stays on the
 * page instead.
 */
function hinted(control: HTMLElement, hint: string, key?: string): HTMLElement {
  hints += 1;
  const id = `hint-${hints}`;
  control.classList.add("hint-anchor");
  for (const button of control.matches("button") ? [control] : control.querySelectorAll("button")) {
    button.setAttribute("aria-describedby", id);
  }
  return h(
    "div",
    { class: "hinted" },
    control,
    h(
      "div",
      { class: "hint", attrs: { id, role: "tooltip", "data-key": key } },
      h("div", { class: "float-edge" }, h("p", { class: "float-card" }, hint)),
    ),
  );
}

/** Where the player opens MesoVibe while its panel is closed: on a Mac it stays in the Dock like
 * any app (app/src/presence.rs). */
function openFrom(os: string | undefined): string {
  return os === "macos" ? "Dock icon" : "system tray icon";
}

/** A net per hour with its sign only when it's a loss: "63.8K", "−2.1K". */
function netPerHour(n: number): string {
  return n < 0 ? `−${formatCompact(-n)}` : formatCompact(n);
}

/** What "Open with MapleStory Classic" does (app/src/presence.rs). */
function startupNote(os: string | undefined): string {
  return `MesoVibe waits in the ${os === "macos" ? "Dock" : "system tray"} and opens with the game. Off, closing the panel quits it.`;
}

/** What the update check sends, in Settings. */
const UPDATE_CHECK_NOTE =
  "Updates: once a day MesoVibe asks GitHub for the newest version. GitHub sees your IP address, as any website does. Nothing installs until you press Restart.";

/** What the price download sends, in Settings (app/src/prices.rs). */
const PRICE_DOWNLOAD_NOTE =
  "Prices: a few times a day MesoVibe downloads them from mesovibe.com, which sees your IP address, as any website does. Nothing about you or your game is sent.";

// MARK: the panel

interface Panel {
  settings: Settings;
  status: Status | null;
  summary: SessionSummary | null;
  view: ViewName;
  notice: { text: string; undo?: string; until: number } | null;
  /** When the EXP bar last read, for "last read 40s ago". */
  lastReadAt: number | null;
  /** The screen has been dark for long: not a map change (dark.ts). */
  longDark: boolean;
  /** Full Screen with no HUD seen for long: maybe a size MesoVibe can't read (dark.ts). */
  fullScreenUnread: boolean;
  snapshot: string | null;
  crashed: string | null;
  info: AppInfo | null;
  /** In a browser: what the strip says about sharing the game window, or null while it goes as it should. */
  shareHelp: ShareHelp | null;
  /** The first EXP/hr of this run has arrived (its one animation). */
  rateShown: boolean;
  /** "Open with MapleStory Classic", once the host has said. */
  startup: Startup | null;
  /** Why the last change to it didn't happen. */
  startupError: string | null;
  /** Where updating stands, once the host has said (app/src/updater.rs). */
  update: UpdateStatus | null;
  /** Why the last "Restart" didn't install. */
  updateError: string | null;
  /** The Chat Hub's lines this run, oldest first. */
  chat: ChatLine[];
  chatTab: ChatChannel;
  /** Messages that arrived while their tab wasn't open. */
  unread: Record<ChatChannel, number>;
  /**
   * The strip's one-time line about the looks: "due" on an install set up before there was a
   * choice, until either of its buttons or a pick in Settings; then, after Try it, the time its
   * confirmation goes.
   */
  lookNotice: "due" | { onUntil: number } | null;
  /** Folding sections and opened rows as the player left them. */
  folds: Folds;
}

/** Whether the host offers a part of the panel: the app offers all of it, a browser leaves out what only an app can do. */
function can(panel: Panel, feature: keyof Features): boolean {
  return panel.info?.features?.[feature] ?? true;
}

/** Where MesoVibe keeps things, in the player's words. */
function keptHere(panel: Panel): string {
  return panel.info?.os === "web" ? "in this browser" : "on this computer";
}

interface StatusLine {
  /** A few words for the strip. */
  text: string;
  tone: "live" | "idle" | "paused" | "warn" | "danger";
  /** Before a session starts, the headline of the Session view, when it says more than `text`. */
  title?: string;
  /** What to do about it, in one line. */
  todo?: string;
}

/** Whether MesoVibe is reading the game, and if not, why and what to do; while it reads, whether the session is running or paused. */
function statusLine(panel: Panel): StatusLine {
  const status = panel.status;
  if (panel.settings.safeMode) return { text: "Safe mode", title: "Safe mode is on", todo: "MesoVibe isn't reading the game.", tone: "idle" };
  // In a browser, MesoVibe reads only a window the player shares.
  const share = panel.shareHelp;
  if (share?.text) return { text: share.text, title: share.title, todo: share.body.join(" "), tone: share.tone };
  if (status === null || !status.reading) return { text: "Starting…", tone: "idle" };
  switch (status.state) {
    case "off":
      return { text: "Not reading", tone: "idle" };
    case "no_game":
      return { text: "Looking for the game…", title: "Open MapleStory Classic", todo: "MesoVibe finds it by itself.", tone: "idle" };
    case "paused":
      return { text: "Game hidden", title: "The game is hidden", todo: "Bring it back to keep reading.", tone: "idle" };
    case "blocked":
      return panel.info?.os === "macos" && can(panel, "privacySettings")
        ? { text: "Can't see the game", title: "Allow screen recording", todo: "Turn on MesoVibe in System Settings, then reopen it.", tone: "danger" }
        : { text: "Can't see the game", todo: status.error ?? undefined, tone: "danger" };
    case "capturing":
      break;
  }
  // Dark for a moment is a map change's fade. Dark for long, MesoVibe isn't seeing the HUD. The
  // watch keeps a dark spell through ticks that brought no new frame, which say nothing either way.
  if (panel.fullScreenUnread) return { text: "Can't read the game", title: "Full Screen size not supported", todo: "Try windowed or 1366×768.", tone: "warn" };
  if (panel.longDark) return { text: "Can't see your EXP bar", todo: "In Full Screen? Try windowed.", tone: "warn" };
  switch (status.unreadable) {
    case "learning":
    case "not_calibrated":
      return { text: "Learning…", title: "Get a few kills", todo: "MesoVibe is learning your EXP bar. First time only.", tone: "live" };
    case "hud_not_found":
    case "no_text":
    case "unknown_glyph":
    case "garbled":
      return { text: "Can't see your EXP bar", todo: "Is something covering it?", tone: "warn" };
    case "unsupported_size":
    case "unsupported_scale":
      return { text: "Can't read the game", title: "Game size not supported", todo: "Try windowed, up to 1366×768.", tone: "warn" };
  }
  // Past a million EXP the bar shows only the percent, so a new install can't tell the level until
  // the next level-up, and nothing counts until then. The form under it asks for it.
  if (status.askLevel) return { text: "Enter your level", title: "What's your level?", todo: "The game hides it past 1M EXP.", tone: "warn" };
  // On a new install the digits' shapes read the bar before any EXP gain, but the session counts a
  // reading only once the bar's own changes confirm it: a few gains, or late in a level a percent
  // or two.
  const bar = status.exp;
  if (bar !== null && !bar.confirmed) {
    return { text: "Checking…", title: "Get a few kills", todo: "MesoVibe is checking your EXP bar. First time only.", tone: "live" };
  }
  // All's well with the reading: the strip says where the session is, while the tracker runs. A
  // crashed tracker's last summary is stale, so it says nothing about the session.
  const summary = panel.crashed === null ? panel.summary : null;
  if (summary?.paused) return { text: "Paused", tone: "paused" };
  if (summary?.canPause) return { text: "Live", tone: "live" };
  return { text: "Ready", title: "Start hunting", todo: summary?.lootOnly ? "Your EXP rate starts with your first kill." : "Your first kill starts the session.", tone: "live" };
}

function captureState(status: Status | null): CaptureState {
  if (status === null || !status.reading) return "off";
  return status.state;
}

function shell(initial: Settings): void {
  const panel: Panel = {
    settings: initial,
    status: null,
    summary: null,
    view: "session",
    notice: null,
    lastReadAt: null,
    longDark: false,
    fullScreenUnread: false,
    snapshot: null,
    crashed: null,
    info: null,
    shareHelp: null,
    rateShown: false,
    startup: null,
    startupError: null,
    update: null,
    updateError: null,
    chat: [],
    chatTab: "whisper",
    unread: { whisper: 0, party: 0, friend: 0 },
    // Set up before there was a choice of look, and none picked since: it stays Dark, the look it
    // had, and the strip offers the Light look once. A new install's first start saves Light
    // (app/src/store.rs), so it never sees this.
    lookNotice: initial.firstRunDone && initial.look === null ? "due" : null,
    folds: new Map(),
  };
  applyLook(shownLook(initial), true);

  // The strip's parts, built once and updated in place.
  const dot = h("span", { class: "dot", attrs: { "aria-hidden": "true" } });
  const statusRow = h("div", { class: "strip-status" });
  // The live region is the words alone, so the pop-out button beside them isn't read out with them.
  const statusText = h("span", { class: "status-text", attrs: { role: "status", "aria-live": "polite" } });
  /** After End or Reset, keyboard focus goes to the matching notice's Undo. */
  let focusUndo: { undo: string; until: number } | null = null;
  const sessionAction = (action: "end" | "reset") => () => {
    focusUndo = { undo: `undo-${action}`, until: Date.now() + FOCUS_UNDO_MS };
    tracker.action(action);
  };
  /**
   * A button in the Session view. A past session's delete takes its own button away with its row,
   * and counting a held rise takes away its line, so focus goes on to the Undo the notice brings,
   * as after End.
   */
  const viewAction = (action: string) => {
    if (action.startsWith("delete-session:")) focusUndo = { undo: "undo-delete", until: Date.now() + FOCUS_UNDO_MS };
    if (action.startsWith("count-held:")) focusUndo = { undo: "undo-count", until: Date.now() + FOCUS_UNDO_MS };
    tracker.action(action);
  };
  /** What the strip last drew in its help row and notice, so a repaint with nothing new keeps them. */
  let paintedHelp = "";
  let paintedNotice: Panel["notice"] | undefined;
  let paintedCloseOut = "";
  const noticeBody = (notice: NonNullable<Panel["notice"]>) => {
    if (notice.undo === undefined) return h("div", { class: "notice-body" }, h("span", {}, notice.text));
    const undo = notice.undo;
    const undoButton = button(
      "Undo",
      () => {
        tracker.action(undo);
        panel.notice = null;
        paintStrip();
      },
      "secondary",
      "notice-undo",
    );
    // Focus arrives here straight after End or Reset; an Enter held down on End must not repeat onto
    // Undo and take it back.
    undoButton.addEventListener("keydown", (event) => {
      if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
    });
    return h("div", { class: "notice-body" }, h("span", {}, notice.text), undoButton);
  };
  /** Pause, Reset and End: the same outlined button, its icon and its word. */
  const actionButton = (key: string, title: string | null, onClick: () => void) =>
    h("button", { class: "action", attrs: { type: "button", title, "data-key": key }, on: { click: onClick } });
  /**
   * In a browser that can: the mini-HUD in a small window of its own (web/pip.ts), opened and
   * closed here. The same button says what a press does next.
   */
  const popOutButton = (popOut: PopOutHost) => {
    let open = false;
    const show = () => {
      popOutAction.replaceChildren(icon("pop-out"), open ? "Pop in" : "Pop out");
      popOutAction.title = open
        ? "Close the mini-HUD window"
        : "Your EXP/hr, mesos/hr and time to level, and the price of the item you point at, in a small window";
    };
    const popOutAction = actionButton("strip-pop-out", null, () => {
      if (open) return popOut.close();
      popOut.open().catch((error: unknown) => {
        panel.notice = { text: `The mini-HUD window didn't open: ${error instanceof Error ? error.message : String(error)}`, until: Date.now() + NOTICE_MS };
        paintStrip();
      });
    });
    popOutAction.classList.add("pop-out");
    popOut.onChange((now) => {
      open = now;
      show();
    });
    show();
    return popOutAction;
  };
  const pauseButton = actionButton("strip-pause", null, () => tracker.action(panel.summary?.paused ? "resume" : "pause"));
  const resetButton = actionButton("strip-reset", "Start over without saving this session (you can undo it)", sessionAction("reset"));
  resetButton.append(icon("reset"), "Reset");
  const endButton = actionButton("strip-end", "End the session and save it to History (you can undo it)", sessionAction("end"));
  endButton.append(icon("end"), "End");
  /** What the Pause button last said, so a repaint with nothing new leaves it alone. */
  let paintedPaused: boolean | null = null;
  const sessionActions = h("div", { class: "strip-actions" }, pauseButton, resetButton, endButton);
  const noticeSlot = h("div", { class: "notice", attrs: { role: "status", "aria-live": "polite" } });
  const updateSlot = h("div", { class: "notice", attrs: { role: "status", "aria-live": "polite", "data-key": "strip-update" } });
  const closeOutSlot = h("div", { class: "notice", attrs: { role: "status", "aria-live": "polite", "data-key": "strip-close-out" } });
  // The level question, built once so what the player types survives the statuses that arrive
  // four times a second; only its error line changes with them.
  const levelInput = h("input", {
    class: "field level-input",
    attrs: { id: "level-input", type: "text", inputmode: "numeric", autocomplete: "off", maxlength: "3", "aria-describedby": "level-error", "data-key": "level-input" },
  }) as HTMLInputElement;
  const levelError = h("p", { class: "level-error", attrs: { id: "level-error", role: "alert", "data-key": "level-error" } });
  /** The player's own words for a level that isn't a number, until they save again. */
  let levelTyped: string | null = null;
  const levelForm = h(
    "form",
    {
      class: "help-body level-ask",
      attrs: { "data-key": "level-ask", novalidate: "" },
      on: {
        submit: (event: Event) => {
          event.preventDefault();
          const level = Number(levelInput.value.trim());
          if (!/^\d{1,3}$/.test(levelInput.value.trim()) || level < 1 || level > 250) {
            levelTyped = "Enter a number, like 71.";
          } else {
            levelTyped = null;
            void host.teachLevel(level).catch(() => {});
          }
          paintLevelError(true);
        },
      },
    },
    h(
      "div",
      { class: "level-field" },
      h("label", { class: "visually-hidden", attrs: { for: "level-input" } }, "Your level"),
      h(
        "div",
        { class: "level-row" },
        levelInput,
        h("button", { class: "button primary", attrs: { type: "submit", "data-key": "level-save" } }, "Save"),
      ),
    ),
    levelError,
  );
  /** Why the last answer wasn't taken; `saved` clears it until the next status says. */
  function paintLevelError(saved = false): void {
    const why = panel.status?.askLevel;
    levelError.textContent =
      levelTyped ??
      (saved
        ? ""
        : why === "mismatch"
          ? "That doesn't match your status bar."
          : why === "not_seen"
            ? "Move your mouse off the status bar and try again."
            : "");
    levelError.hidden = levelError.textContent === "";
  }
  const lookSlot = h("div", { class: "notice", attrs: { role: "status", "aria-live": "polite", "data-key": "strip-look" } });
  const helpSlot = h("div", { class: "help" });
  const strip = h(
    "header",
    { class: "strip", attrs: { "aria-label": "Session", tabindex: "-1" } },
    statusRow,
    sessionActions,
    noticeSlot,
    closeOutSlot,
    lookSlot,
    updateSlot,
  );
  const playTime = h("span", { class: "play-time number", attrs: { title: "Time played this session" } });
  const popOutAction = host.popOut === undefined ? null : popOutButton(host.popOut);
  statusRow.append(dot, statusText, playTime);
  if (popOutAction !== null) statusRow.append(popOutAction);

  // The Session view's parts, built once and updated in place, so live readings never take the
  // keyboard's place.
  const mapName = h("p", { class: "map-name" });
  const hero = h("span", { class: "number-hero" });
  const heroBox = h("div", { class: "hero" }, hero, h("span", { class: "hero-unit" }, "EXP/hr"), h("span", { class: "hero-window" }, "last 5 min"));
  const heroEmpty = h("p", { class: "hero-empty" });
  const paceStale = h("p", { class: "pace-stale" });
  const eta = h("strong", { class: "eta number" });
  const levelTo = h("span", {});
  const etaRow = h("p", { class: "eta-row" }, eta, levelTo);
  const levelBar = h("div", { class: "level-bar" });
  const levelPct = h("span", { class: "number" });
  const toGo = h("span", { class: "number" });
  const toGoRow = h("div", { class: "to-go" }, levelPct, toGo);
  const pace = h("section", { class: "pace", attrs: { "aria-label": "EXP" } }, heroBox, heroEmpty, paceStale, etaRow, levelBar, toGoRow);
  const overallRate = h("dd", { class: "number" });
  const overallBox = h("div", {}, h("dt", {}, "Whole session"), overallRate);
  const gained = h("dd", { class: "number" });
  const overall = h(
    "dl",
    { class: "overall" },
    overallBox,
    h("div", {}, h("dt", {}, "EXP gained"), gained),
  );
  const overallExtra = h("p", { class: "overall-extra" });
  const overviewBody = h("section", { class: "overview" }, h("h1", { class: "visually-hidden" }, "Session"), mapName, pace, overall, overallExtra);

  // The session's mesos: the rate as its headline, then the sum it comes from.
  const mesosPace = h("span", { class: "number-hero" });
  const mesosHero = h("div", { class: "hero" }, mesosPace, h("span", { class: "hero-unit" }, "mesos/hr"));
  const bookRemind = h("p", { class: "book-remind" });
  const bookRows = h("dl", { class: "book-rows" });
  /** The Session Tracker's notes under the mesos: what it can't read, and rises to count or not. */
  const sessionRest = h("div", { class: "session-rest" });
  const booksBody = h(
    "section",
    { class: "books", attrs: { "aria-label": "Mesos" } },
    mesosHero,
    bookRemind,
    bookRows,
    sessionRest,
  );
  /** The potions behind the Potions row, opened by pressing it. */
  let potionsOpen = false;

  /**
   * Before a session: one headline, one line and the one thing to press, in the middle of the
   * view. The same help row sits in the strip on the other tabs and once a session runs.
   */
  const startTitle = h("h2", { class: "start-title" });
  const start = h("section", { class: "start" }, startTitle);
  const overview = h("div", { class: "session" }, start, overviewBody, booksBody);

  // A tab stop of its own, so a view with nothing to press in it (What MesoVibe sees) still scrolls
  // from the keyboard.
  const view = h("main", { class: "view", attrs: { tabindex: "0" } });
  /** A view's name, for screen readers: on screen, the rail already marks where the player is. */
  const viewTitle = (name: ViewName) => h("h1", { class: "visually-hidden" }, VIEWS[name][0]);
  const railButtons = new Map<ViewName, HTMLButtonElement>();
  /** A rail item: its icon with its name under it, and the name for screen readers and the pointer. */
  const railItem = (name: ViewName, ...extra: Node[]) => {
    const [label, glyph] = VIEWS[name];
    const item = h(
      "button",
      {
        class: "rail-item",
        attrs: { type: "button", "aria-label": label, title: label, "data-view": name },
        on: { click: () => show(name) },
      },
      icon(glyph),
      name === "sees"
        ? // One word fits the rail; a wide browser tab has room for the whole name (style.css).
          h("span", { class: "rail-label", attrs: { "aria-hidden": "true" } }, h("span", { class: "rail-long" }, "What MesoVibe "), h("span", { class: "rail-short" }, "sees"))
        : h("span", { class: "rail-label", attrs: { "aria-hidden": "true" } }, label),
      ...extra,
    );
    railButtons.set(name, item);
    return item;
  };
  const chatBadge = h("span", { class: "rail-badge number", attrs: { "aria-hidden": "true" } });
  const rail = h(
    "nav",
    { class: "rail", attrs: { "aria-label": "Views" } },
    // The browser version's name at the start of its top bar, when a wide tab puts the rail there.
    WEB
      ? h(
          "span",
          { class: "rail-brand", attrs: { "aria-hidden": "true" } },
          h("img", { attrs: { src: `${import.meta.env.BASE_URL}logo.svg`, alt: "", width: "22", height: "22" } }),
          "MesoVibe",
        )
      : null,
    railItem("session"),
    railItem("loot"),
    railItem("prices"),
    railItem("chat", chatBadge),
    railItem("settings"),
    railItem("sees"),
  );
  replace(root, h("div", { class: "app" }, h("div", { class: "main" }, strip, view), rail));

  // Redraws that come on their own, from readings and the tracker, wait for a press to finish: a
  // view redrawn under the pointer would lose the click.
  const betweenPresses = redrawsBetweenPresses();
  const redrawView = () => betweenPresses(paintView);
  const redrawSettings = () => {
    if (panel.view === "settings") redrawView();
  };
  const chatIfShown = () => {
    if (panel.view === "chat") paintChat();
  };
  const redrawChat = () => betweenPresses(chatIfShown);

  const tracker = new PluginHost(
    "session-tracker",
    "Session Tracker",
    host,
    {
      render: (page) => {
        const shown = page === null ? panel.view === "session" || panel.view === "loot" : panel.view === (page ?? "session");
        if (shown) redrawView();
      },
      summary: (summary) => {
        const turned = panel.summary?.autoPause !== summary?.autoPause;
        panel.summary = summary;
        paintStrip();
        // Settings shows the tracker's own setting, so it follows a change the tracker made.
        if (turned) redrawSettings();
        void host.shareSummary(summary);
      },
      notice: (text, undo) => {
        panel.notice = undo === undefined ? { text, until: Date.now() + NOTICE_MS } : { text, undo, until: Date.now() + NOTICE_MS };
        paintStrip();
      },
      crashed: (message) => {
        panel.crashed = message;
        paintStrip();
        paintView();
      },
    },
    "off",
  );
  /**
   * The tracker has had the EXP bar since it started. The engine reports the bar only when it
   * changes, so a tracker that missed that report (the panel opened after it, or the tracker was
   * restarted) gets the bar from the status instead, and shows the level and its bar before the
   * first gain.
   */
  let trackerHasBar = false;
  /** Likewise the map: the engine reports it only when it changes. */
  let trackerHasMap = false;
  const startTracker = () => {
    trackerHasBar = false;
    trackerHasMap = false;
    void tracker.start();
  };
  startTracker();

  const setSafeMode = async (on: boolean) => {
    panel.settings = await host.setSafeMode(on);
    pricesTab.setPointing(panel.settings.priceLabel && !panel.settings.safeMode);
    paintStrip();
    paintView();
  };

  /** "Restart": MesoVibe restarts into the new version, so this only returns when it couldn't. */
  const installUpdate = async () => {
    panel.updateError = null;
    try {
      await host.installUpdate();
    } catch (error) {
      panel.updateError = error instanceof Error ? error.message : String(error);
    }
    paintStrip();
    if (panel.view === "settings") paintView();
  };
  const restartButton = (key: string) => button("Restart", () => void installUpdate(), "secondary", key);

  /** The strip's update line as last drawn, so a repaint with nothing new keeps a focused button. */
  let paintedUpdate = "";
  function paintUpdate(): void {
    const update = panel.update;
    const key = JSON.stringify([update?.state, update?.version, panel.updateError]);
    if (key === paintedUpdate) return;
    paintedUpdate = key;
    if (panel.updateError !== null) {
      replace(
        updateSlot,
        h(
          "p",
          { class: "text notice-problem", attrs: { role: "alert", "data-key": "strip-update-error" } },
          h("span", { class: "error-subject" }, "The update didn't install. "),
          panel.updateError,
        ),
      );
    } else if (update?.state === "ready" && update.version !== null) {
      replace(updateSlot, h("div", { class: "notice-body" }, h("span", {}, `Version ${update.version} is ready`), restartButton("strip-update-restart")));
    } else if (update?.state === "installing" && update.version !== null) {
      replace(updateSlot, h("div", { class: "notice-body" }, h("span", {}, `Restarting into ${update.version}…`)));
    } else {
      replace(updateSlot);
    }
  }

  const setStartup = async (on: boolean) => {
    try {
      panel.startup = await host.setStartup(on);
      panel.startupError = null;
    } catch (error) {
      panel.startupError = error instanceof Error ? error.message : String(error);
    }
    if (panel.view === "settings") paintView();
  };

  /** The world whose prices the Prices tab shows, from the tab or from Settings. */
  const setPriceWorld = async (world: World) => {
    panel.settings = await host.setPriceWorld(world);
    pricesTab.setWorld(panel.settings.priceWorld);
    if (panel.view === "settings") paintView();
  };
  const pricesTab = new PricesTab(host, panel.settings.priceWorld, (world) => void setPriceWorld(world));
  pricesTab.setPointing(panel.settings.priceLabel && !panel.settings.safeMode);

  /** "Item prices": the price label over the game. */
  const setPriceLabel = async (on: boolean) => {
    panel.settings = await host.setPriceLabel(on);
    pricesTab.setPointing(panel.settings.priceLabel && !panel.settings.safeMode);
    if (panel.view === "settings" || panel.view === "sees") paintView();
  };

  /**
   * Light or Dark, from Settings or the one-time line. The page changes at once, with no
   * transition, and the mini-HUD with it; either way the one-time line is done.
   */
  const setLook = async (look: Look, from: "settings" | "notice") => {
    const notice = panel.lookNotice;
    applyLook(look, true);
    const hadFocus = from === "settings" && document.activeElement?.closest(".two-choice") != null;
    panel.lookNotice = from === "notice" && look === "light" ? { onUntil: Date.now() + LOOK_ON_MS } : null;
    paintLook();
    try {
      panel.settings = await host.setLook(look);
    } catch {
      // Not saved (the settings file couldn't be written): back to the look that is saved, and the
      // one-time line as it was, rather than a look that's gone at the next start.
      panel.lookNotice = notice;
    }
    const shown = shownLook(panel.settings);
    applyLook(shown, true);
    paintLook();
    if (panel.view === "settings") {
      paintView();
      // The view was rebuilt: keep the keyboard on the chosen look, as arrow keys expect.
      if (hadFocus) root.querySelector<HTMLElement>(`[data-key="look-${shown}"]`)?.focus();
    }
  };

  /** The one-time line's state as last drawn. */
  let paintedLook = "";
  function paintLook(): void {
    const notice = panel.lookNotice;
    const key = notice === null ? "" : notice === "due" ? "due" : "on";
    if (key === paintedLook) return;
    paintedLook = key;
    const hadFocus = lookSlot.contains(document.activeElement);
    replace(
      lookSlot,
      notice === null
        ? null
        : notice === "due"
          ? h(
              "div",
              { class: "notice-body" },
              h("span", {}, "New light look"),
              button("Try it", () => void setLook("light", "notice"), "secondary", "look-try"),
              h("button", { class: "text-button", attrs: { type: "button", "data-key": "look-keep-dark" }, on: { click: () => void setLook("dark", "notice") } }, "Keep dark"),
            )
          : h("div", { class: "notice-body" }, h("span", {}, "Light look on. Change it in Settings.")),
    );
    // The line never takes focus on its own; a press that took its button away leaves it on the strip.
    if (hadFocus && !lookSlot.contains(document.activeElement)) strip.focus({ preventScroll: true });
  }

  const setDisplay = async (change: Partial<Display>) => {
    const s = panel.settings;
    panel.settings = await host.setDisplay({ dock: s.dock, miniHud: s.miniHud, corner: s.miniHudCorner, ...change });
    if (panel.view === "settings") paintView();
  };

  function show(name: ViewName): void {
    if (panel.view === "sees" && name !== "sees") void host.watch(false);
    if (name === "sees" && panel.view !== "sees") void host.watch(true);
    if (panel.view === "prices" && name !== "prices") pricesTab.closed();
    panel.view = name;
    if (name === "chat") panel.unread[panel.chatTab] = 0;
    for (const [n, item] of railButtons) item.setAttribute("aria-current", n === name ? "page" : "false");
    placeHelp(statusLine(panel));
    paintRail();
    paintView();
    if (name === "prices") pricesTab.opened();
    if (name === "chat") view.scrollTop = view.scrollHeight;
    view.focus({ preventScroll: true });
  }

  /** The Chat rail item's unread count: a number and words, never color alone. */
  function paintRail(): void {
    const total = CHANNELS.reduce((sum, c) => sum + panel.unread[c], 0);
    chatBadge.textContent = total === 0 ? "" : total > 99 ? "99+" : String(total);
    chatBadge.hidden = total === 0;
    const label = total === 0 ? "Chat" : `Chat, ${total} unread`;
    const chat = railButtons.get("chat");
    chat?.setAttribute("aria-label", label);
    chat?.setAttribute("title", label);
  }

  /**
   * New chat lines: kept, and counted as unread unless their tab is open. A line already kept (each
   * has its own id) comes again once it's read whole: its picture takes the old one's place, and
   * it isn't new.
   */
  function addChat(fresh: ChatLine[]): void {
    const known = new Map(panel.chat.map((line, at) => [line.id, at]));
    const lines = fresh.filter((line) => !known.has(line.id));
    const redrawn = fresh.filter((line) => known.has(line.id));
    if (redrawn.length > 0) {
      panel.chat = panel.chat.slice();
      for (const line of redrawn) panel.chat[known.get(line.id) as number] = line;
    }
    if (lines.length === 0) {
      if (redrawn.length > 0) redrawChat();
      return;
    }
    panel.chat = [...panel.chat, ...lines].slice(-KEEP_LINES);
    for (const line of lines) {
      if (line.continues) continue;
      if (panel.view !== "chat" || panel.chatTab !== line.channel) panel.unread[line.channel] += 1;
    }
    paintRail();
    redrawChat();
  }

  /** Repaints the Chat view, staying at the newest line if the player was there. */
  function paintChat(): void {
    const atBottom = view.scrollTop + view.clientHeight >= view.scrollHeight - 8;
    const top = view.scrollTop;
    paintView();
    view.scrollTop = atBottom ? view.scrollHeight : top;
  }

  /** The session has numbers of its own to show. */
  const started = () => (panel.summary?.expGained ?? 0) > 0 || panel.summary?.expPerHour != null;

  /** Puts the help row where the player looks: mid-page before a session, else in the strip. */
  function placeHelp(line: StatusLine): void {
    const mid = panel.view === "session" && !started() && panel.crashed === null;
    startTitle.textContent = line.title ?? line.text;
    start.hidden = !mid;
    const home = mid ? start : strip;
    if (helpSlot.parentElement !== home) {
      if (mid) start.append(helpSlot);
      else statusRow.after(helpSlot);
    }
    // "Ready" needs no words on the other tabs.
    helpSlot.hidden = !mid && line.tone === "live";
  }

  function paintStrip(): void {
    const line = statusLine(panel);
    dot.className = `dot ${line.tone}`;
    statusRow.className = `strip-status ${line.tone}`;
    statusText.textContent = line.text;

    const status = panel.status;
    const blocked = !panel.settings.safeMode && status?.state === "blocked";
    // Statuses arrive four times a second; rebuild the help row only when it changes, so a focused
    // button stays the same element and screen readers aren't told about it again.
    const share = panel.settings.safeMode ? null : panel.shareHelp;
    const asking = status?.state === "capturing" && Boolean(status.askLevel) && !panel.settings.safeMode;
    const helpKey = JSON.stringify([
      panel.settings.safeMode,
      blocked,
      line.todo ?? null,
      // The macOS "Open System Settings" button depends on them, and app info can arrive late.
      panel.info?.os ?? null,
      can(panel, "privacySettings"),
      share === null ? null : share.actions.map((action) => action.key),
      asking,
    ]);
    if (helpKey !== paintedHelp) {
      paintedHelp = helpKey;
      const helpHadFocus = helpSlot.contains(document.activeElement);
      // Safe mode is turned on only in Settings, so a new player isn't offered it before MesoVibe
      // has had a chance to read the game; here is only the way back.
      const actions = panel.settings.safeMode
        ? [button("Start reading", () => void setSafeMode(false), "primary", "start-reading")]
        : share !== null && share.actions.length > 0
          ? share.actions.map((action) => button(action.label, action.act, action.primary ? "primary" : "secondary", action.key))
          : blocked
            ? [
                panel.info?.os === "macos" && can(panel, "privacySettings")
                  ? button("Open System Settings", () => void host.openPrivacySettings(), "primary", "help-open")
                  : null,
                button("Try again", () => void host.retry(), "secondary", "help-retry"),
              ]
            : [];
      replace(
        helpSlot,
        line.todo ? h("p", {}, line.todo) : null,
        asking ? levelForm : null,
        actions.length === 0 ? null : h("div", { class: "actions" }, ...actions),
      );
      // Start reading removes itself; keep the keyboard place in the strip, as End and Reset do.
      if (helpHadFocus && !helpSlot.contains(document.activeElement)) strip.focus({ preventScroll: true });
    }
    paintLevelError();
    placeHelp(line);

    const summary = panel.summary;
    const stale = panel.lastReadAt !== null && (status?.atMs ?? Date.now()) - panel.lastReadAt > STALE_MS;
    const paused = summary?.paused === true;
    // Pause, Reset and End as the tracker offers them: a press it can't act on is shown but off, so
    // the three keep their places. None at all before a gain, while capture is blocked or the
    // tracker has crashed, when a press could not reach it.
    resetButton.disabled = !summary?.canReset;
    endButton.disabled = !summary?.canEnd;
    pauseButton.disabled = !summary?.canPause;
    if (paused !== paintedPaused) {
      // The same button, so keyboard focus stays on it from Pause to Resume and back.
      paintedPaused = paused;
      pauseButton.replaceChildren(icon(paused ? "resume" : "pause"), paused ? "Resume" : "Pause");
    }
    pauseButton.title = !paused
      ? "Pause the session: time and EXP don't count until you resume"
      : summary?.autoPaused
        ? "Resume the session: your next kill resumes it too"
        : "Resume the session: time and EXP count again";
    const noActions =
      panel.settings.safeMode || blocked || panel.crashed !== null || !(summary?.canReset || summary?.canEnd || summary?.canPause);
    sessionActions.hidden = noActions;
    // Until a window is shared there are no figures to pop out.
    if (popOutAction !== null) popOutAction.hidden = panel.shareHelp?.text != null;
    statusText.title = summary?.paused && summary.autoPaused ? "No EXP for a minute. Your next kill resumes it." : "";
    playTime.textContent = noActions || summary === null || !started() || line.tone === "warn" ? "" : playClock(summary.activeMs);
    paintOverview(stale);

    const notice = panel.notice;
    const undoHadFocus = noticeSlot.contains(document.activeElement);
    // Rebuilt only when the notice changes, so a focused Undo stays put.
    if (notice !== paintedNotice) {
      paintedNotice = notice;
      replace(noticeSlot, notice === null ? null : noticeBody(notice));
    }
    // Focus follows End and Reset to their own notice's Undo, and back to the strip when that notice
    // goes, so keyboard and screen-reader users never lose their place. Only the matching notice,
    // and only soon after the press, may take focus.
    const undoButton = noticeSlot.querySelector<HTMLElement>('[data-key="notice-undo"]');
    if (focusUndo !== null) {
      const fresh = Date.now() <= focusUndo.until;
      if (fresh && undoButton !== null && notice?.undo === focusUndo.undo) {
        undoButton.focus();
        focusUndo = null;
      } else if (!fresh) {
        focusUndo = null;
      }
    }
    if (undoHadFocus && undoButton === null) strip.focus({ preventScroll: true });
    // After End, what's sold at a shop still counts for the session for a while: a fixed time,
    // never a countdown, under the notice row and above the update line.
    const due = summary?.closeOutBy ?? null;
    const closeKey = due === null ? "" : String(due);
    if (closeKey !== paintedCloseOut) {
      paintedCloseOut = closeKey;
      const by = due === null ? "" : new Date(due).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
      replace(closeOutSlot, due === null ? null : h("div", { class: "notice-body" }, h("span", {}, `Sell your loot by ${by} to count it`)));
    }
    paintLook();
    paintUpdate();
  }

  /** The map's name as last drawn, so a repaint with nothing new keeps its picture. */
  let paintedMap = "";
  /** The overview's map: the picture of its name, or why there's none. */
  function paintMap(): void {
    const status = panel.status;
    const reading = status !== null && status.reading && !panel.settings.safeMode;
    const key = status?.map?.key ?? null;
    let state: string;
    if (!reading) state = "off";
    else if (status.map === null) state = "looking";
    else if (key === null) state = "unread";
    else {
      tracker.pictures.want([key]);
      const picture = tracker.pictures.get(key);
      state = `${key}\n${picture === undefined ? "loading" : picture === null ? "missing" : "shown"}`;
    }
    if (state === paintedMap) return;
    paintedMap = state;
    const known = key !== null && reading && status.map !== null;
    mapName.className = known ? "map-name" : "map-name unknown";
    mapName.hidden = !known && state !== "unread";
    replace(
      mapName,
      known
        ? namePicture({ gameText: key, label: "The map you're on, as MesoVibe read it" }, tracker.pictures)
        : state === "unread"
          ? "Open your minimap to see the map"
          : null,
    );
  }

  /** The session's mesos as last drawn. */
  let paintedBooks = "";
  /**
   * The session's mesos: mesos/hr, then what was picked up, the potions' cost, what was sold, any
   * big jumps counted, and the net they add up to. A row shows once its figure is known. With no
   * total read yet, or an old one, a line asks for the inventory.
   */
  function paintBooks(books: SessionBooks | null, started: boolean): void {
    const lootPerHour = panel.summary?.lootPerHour ?? null;
    const paused = panel.summary?.paused === true;
    booksBody.hidden = !started || (books === null && sessionRest.childElementCount === 0);
    const key = JSON.stringify([books, lootPerHour, paused, potionsOpen]);
    if (key === paintedBooks) return;
    paintedBooks = key;
    const row = (label: string | Node, value: string, tone: "gain" | "cost" | "unknown", title?: string) =>
      h("div", { class: "book-row" }, h("dt", {}, label), h("dd", { class: tone, attrs: { title } }, value));
    const gain = (n: number | null): [string, "gain" | "unknown"] =>
      n === null ? ["—", "unknown"] : n === 0 ? ["0", "unknown"] : [`+${formatDigits(n)}`, "gain"];
    // An old or paused mesos/hr never looks current: muted, with why in its tooltip.
    const old = lootPerHour !== null && (books?.mesosStale || paused);
    // Before the first total there's one thing to do and nothing to show: no dashes, only the ask.
    const unread = lootPerHour === null && books?.pickedUp == null;
    mesosHero.hidden = unread;
    mesosPace.textContent = lootPerHour === null ? "—" : formatCompact(lootPerHour);
    mesosPace.classList.toggle("stale", old || lootPerHour === null);
    mesosPace.title = old ? (paused ? "Paused" : "Open your inventory to update") : "";
    // One ask at a time: to start, for the second total a rate needs, or for a fresh one.
    bookRemind.hidden = panel.status?.mesos === "unsupported" || (books?.mesosDue !== true && !unread && !(books !== null && lootPerHour === null && panel.summary?.askForMesos));
    bookRemind.textContent =
      panel.summary?.mesosRead !== true ? "Open your inventory to count mesos" : lootPerHour === null ? "Open your inventory again for a rate" : "Open your inventory to update";
    if (books === null) {
      replace(bookRows);
      return;
    }
    // The grind's own result first, mesos picked up less what potions cost, then what selling the
    // loot added, which comes later, in town.
    const rows: HTMLElement[] = books.pickedUp === null ? [] : [row("Picked up", ...gain(books.pickedUp))];
    // The cost is short of the session's when potions went uncounted for a while.
    const short = potionsShort(books);
    const plus = short === null ? "" : "+";
    const lines = books.potionLines ?? [];
    const potions =
      lines.length === 0
        ? "Potions"
        : h(
            "button",
            {
              class: "book-open",
              attrs: { type: "button", "aria-expanded": potionsOpen ? "true" : "false", "data-key": "potions-open" },
              on: {
                click: () => {
                  potionsOpen = !potionsOpen;
                  paintBooks(panel.summary?.books ?? null, true);
                },
              },
            },
            "Potions",
            icon("chevron"),
          );
    if (books.potions !== null) {
      rows.push(
        row(
          potions,
          books.potions === 0 ? `0${plus}` : `−${formatDigits(books.potions)}${plus}`,
          books.potions === 0 ? "unknown" : "cost",
          short === null ? undefined : `At least ${formatDigits(books.potions)}: ${short}`,
        ),
      );
    }
    if (potionsOpen) {
      for (const line of lines) {
        rows.push(h("div", { class: "book-row sub" }, h("dt", {}, `${line.name} ×${formatDigits(line.used)}`), h("dd", {}, formatDigits(line.cost))));
      }
      if (books.potionsPerHour !== null) rows.push(h("div", { class: "book-row sub" }, h("dt", {}, "Per hour"), h("dd", {}, formatCompact(books.potionsPerHour))));
      rows.push(h("div", { class: "book-note" }, h("dt", { class: "visually-hidden" }, "What counts"), h("dd", {}, "Counts Meat, Lemon, and Orange, White and Blue Potions in your quick slots.")));
    }
    if (books.sold !== null) rows.push(row("Sold", ...gain(books.sold)));
    if (books.counted > 0) rows.push(row("Big jumps counted", ...gain(books.counted)));
    // The net leaves the potions out, and says so, while their cost isn't known.
    const net = netCell(books, formatDigits);
    if (books.net !== null) rows.push(h("div", { class: "book-total" }, h("dt", {}, net.label, books.netPerHour == null ? null : h("span", { class: "per-hour number" }, `${netPerHour(books.netPerHour)}/hr`)), h("dd", { class: net.tone, attrs: { title: net.title } }, net.text)));
    replace(bookRows, ...rows);
  }

  const paintMesos = () => paintBooks(panel.summary?.books ?? null, started());

  /** "46m 44s", "1h 05m", "12s": the session's play time, ticking with it. */
  function playClock(ms: number): string {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
    if (minutes > 0) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
    return `${seconds}s`;
  }

  /**
   * The Session view's figures: the map; the recent pace (the last 5 minutes' EXP/hr), the time to
   * level and the EXP to go; the session's own EXP/hr and EXP gained; then its mesos. Nothing here
   * is a guess: a figure not known yet is left out, or a line says why.
   */
  function paintOverview(stale: boolean): void {
    const summary = panel.summary;
    const status = panel.status;
    const paused = summary?.paused === true;
    const running = started();
    const level = summary?.level ?? null;
    overviewBody.hidden = panel.crashed !== null || (!running && level === null);
    // A stale or paused session's figures stand still: muted, never re-colored.
    overviewBody.classList.toggle("dim", stale || paused);
    paintMap();

    // The recent pace: no gain in the last 5 minutes is a rate of 0, not an unknown, once the
    // session has a rate (as on the mini-HUD).
    const recent = summary?.recentExpPerHour ?? (summary?.expPerHour != null ? 0 : null);
    if (recent === null) {
      heroBox.hidden = true;
      heroEmpty.textContent = running ? "Measuring your EXP/hr…" : "";
    } else {
      hero.textContent = formatExpRate(recent);
      hero.title = `${formatDigits(recent)} EXP per hour over the last 5 minutes`;
      heroBox.hidden = false;
      heroEmpty.textContent = "";
      if (!panel.rateShown) {
        panel.rateShown = true;
        heroBox.classList.add("arrive");
      }
    }
    paceStale.textContent =
      stale && panel.lastReadAt !== null ? `Last read ${Math.round(((status?.atMs ?? Date.now()) - panel.lastReadAt) / 1000)}s ago` : "";

    const minutes = summary?.minutesToLevel ?? null;
    etaRow.hidden = level === null;
    if (level !== null) {
      eta.textContent = minutes === null ? `Lv ${level}` : formatMinutes(minutes);
      // The tracker times the level at the session's own rate, the one under the pace.
      eta.title = minutes === null || summary?.expPerHour == null ? "" : `At your session rate of ${formatExpRate(summary.expPerHour)} EXP/hr`;
      levelTo.textContent = minutes === null ? "" : ` to Lv ${level + 1}`;
    }
    const pct = summary?.pctHundredths ?? null;
    levelBar.hidden = level === null || pct === null;
    if (pct !== null) replace(levelBar, h("div", { class: "progress", attrs: { role: "progressbar", "aria-label": "Level progress", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.round(pct / 100)) } }, fill(pct / 10_000)));
    levelPct.textContent = pct === null ? "" : formatPercent(pct);
    // Worked out from the percent alone, the EXP to go is within a hundredth of a percent.
    const left = level === null ? null : (summary?.expToGo ?? null);
    toGoRow.hidden = left === null;
    toGo.textContent = left === null ? "" : `${summary?.expToGoApprox ? "≈" : ""}${formatDigits(left)} to go`;
    toGo.title = left !== null && summary?.expToGoApprox ? "Worked out from your EXP percent, so close but not exact" : "";

    overall.hidden = !running;
    overallBox.hidden = summary?.expPerHour == null;
    overallRate.textContent = summary?.expPerHour == null ? "—" : `${formatExpRate(summary.expPerHour)}/hr`;
    overallRate.title = summary?.expPerHour == null ? "" : `${formatDigits(summary.expPerHour)} EXP per hour over the session`;
    gained.textContent = formatDigits(summary?.expGained ?? 0);
    const ups = summary?.levelUps ?? 0;
    const lost = summary?.expLost ?? 0;
    const extra = [ups > 0 ? `${ups} level-up${ups === 1 ? "" : "s"}` : null, lost > 0 ? `${formatDigits(lost)} EXP lost` : null].filter(
      (part) => part !== null,
    );
    overallExtra.textContent = extra.join(" · ");
    overallExtra.hidden = !running || extra.length === 0;
    betweenPresses(paintMesos);
  }

  /** One of the Session Tracker's views, or, when it has crashed, why and a way to restart it. */
  function trackerView(nodes: ViewNode[]): Node[] {
    if (panel.crashed === null) return renderView(nodes, viewAction, tracker.pictures, "v", panel.folds);
    return [
      h(
        "section",
        { class: "block" },
        h("p", { class: "state error", attrs: { role: "alert" } }, panel.crashed),
        button(
          "Restart",
          () => {
            panel.crashed = null;
            // The old numbers belong to the stopped tracker; the restarted one sends its own,
            // and until then there is nothing for End or Reset to act on.
            panel.summary = null;
            startTracker();
            paintStrip();
          },
          "primary",
          "restart",
        ),
      ),
    ];
  }

  function paintView(): void {
    // Which view is showing, for the browser version's wide layouts.
    view.dataset.view = panel.view;
    switch (panel.view) {
      case "session":
        // Kept whole, so a redraw never takes the keyboard's place; only the notes are drawn again.
        if (panel.crashed !== null) {
          replace(view, ...trackerView([]));
          break;
        }
        if (!view.contains(overview)) replace(view, overview);
        replace(sessionRest, ...trackerView(tracker.view));
        paintStrip();
        break;
      case "loot":
        replace(view, viewTitle("loot"), ...trackerView(tracker.pages.loot ?? []));
        break;
      case "prices":
        // The tab is kept whole, so a repaint never takes what the player is typing.
        if (!view.contains(pricesTab.root)) replace(view, viewTitle("prices"), pricesTab.root);
        break;
      case "chat":
        replace(view, viewTitle("chat"), ...chatView());
        break;
      case "sees":
        replace(view, viewTitle("sees"), ...seesView());
        break;
      case "settings":
        replace(view, viewTitle("settings"), ...settingsView());
        break;
    }
  }

  /** What's wrong with reading chat right now, if anything, in words the player can act on. */
  function chatNote(): string | null {
    const status = panel.status;
    if (panel.settings.safeMode || status?.reading === false) return "Not reading the game right now";
    if (status === null || status.state !== "capturing") return null;
    switch (status.chat) {
      case "not_found":
        return "Can't see the chat box";
      case "scrolled_back":
        return "Scroll the game's chat back down for new lines";
      case "unsupported":
        return "Can't read chat at this game size";
      default:
        return null;
    }
  }

  /** Changes the chat overlay's settings: on or off, its chat types, their colors or where it sits. */
  function setChatOverlay(change: { on?: boolean; channels?: ChatChannels; colors?: ChatColors; position?: ChatPosition }): void {
    const s = panel.settings;
    void host
      .setChatOverlay(
        change.on ?? s.chatOverlay,
        change.channels ?? s.chatOverlayChannels,
        change.colors ?? s.chatOverlayColors,
        change.position ?? s.chatOverlayPosition,
      )
      .then((settings) => {
        panel.settings = settings;
        if (panel.view === "settings") paintView();
      });
  }

  function chatView(): (Node | null)[] {
    const tab = panel.chatTab;
    const shown = messages(panel.chat.filter((line) => line.channel === tab));
    const note = chatNote();
    const tabs = h(
      "div",
      { class: "chat-tabs", attrs: { role: "tablist", "aria-label": "Chat types" } },
      ...CHANNELS.map((channel) => {
        const unread = panel.unread[channel];
        return h(
          "button",
          {
            class: "chat-tab",
            attrs: {
              type: "button",
              role: "tab",
              "aria-selected": channel === tab ? "true" : "false",
              "data-key": `chat-tab-${channel}`,
              "aria-label": unread === 0 ? TAB_NAME[channel] : `${TAB_NAME[channel]}, ${unread} unread`,
            },
            on: {
              click: () => {
                panel.chatTab = channel;
                panel.unread[channel] = 0;
                paintRail();
                paintView();
                view.scrollTop = view.scrollHeight;
              },
            },
          },
          TAB_NAME[channel],
          unread === 0 ? null : h("span", { class: "chat-count number", attrs: { "aria-hidden": "true" } }, String(unread)),
        );
      }),
    );
    const items: Node[] = [];
    for (const message of shown) {
      if (message.gapBefore) items.push(h("li", { class: "chat-gap" }, "Some lines may be missing"));
      items.push(
        h("li", { class: "chat-message" }, h("span", { class: "chat-time number" }, clockTime(message.atMs)), messageText(message)),
      );
    }
    return [
      h(
        "section",
        { class: "block", attrs: { "aria-label": "Chat" } },
        tabs,
        note === null ? null : h("p", { class: "state", attrs: { role: "status" } }, note),
        shown.length === 0
          ? h("p", { class: "state empty" }, NO_LINES[tab])
          : h("ol", { class: "chat-log", attrs: { "aria-label": `${CHANNEL_NAME[tab]} messages` } }, ...items),
      ),
    ];
  }

  /** One of a few options, as joined buttons at the end of a setting's row. Arrow keys move and pick. */
  function choice<T extends string>(name: string, options: readonly (readonly [T, string])[], chosen: T, key: string, pick: (value: T) => void): HTMLElement {
    const id = `${key}-name`;
    return h(
      "div",
      { class: "setting-row" },
      h("span", { attrs: { id } }, name),
      h(
        "div",
        { class: "two-choice", attrs: { role: "radiogroup", "aria-labelledby": id } },
        ...options.map(([value, label], i) =>
          h(
            "button",
            {
              class: "choice",
              attrs: {
                type: "button",
                role: "radio",
                "aria-checked": value === chosen ? "true" : "false",
                // Tab enters the group on the chosen one; arrows do the rest.
                tabindex: value === chosen ? "0" : "-1",
                "data-key": `${key}-${value}`,
              },
              on: {
                click: () => pick(value),
                keydown: (event) => {
                  const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[(event as KeyboardEvent).key];
                  if (step === undefined) return;
                  event.preventDefault();
                  const next = options[(i + step + options.length) % options.length];
                  if (next !== undefined) pick(next[0]);
                },
              },
            },
            label,
          ),
        ),
      ),
    );
  }

  /** Chat over the game: whether it shows, where, and for each chat type whether and in what color. */
  function chatOverGame(): (Node | null)[] {
    const s = panel.settings;
    return [
      toggle("Chat over the game", s.chatOverlay, (on) => setChatOverlay({ on }), "chat-overlay"),
      ...(s.chatOverlay
        ? [
            h(
              "div",
              { class: "sub-settings" },
              choice("Where", CHAT_POSITIONS, s.chatOverlayPosition, "chat-position", (position) => setChatOverlay({ position })),
              ...CHANNELS.map(colorRow),
            ),
          ]
        : []),
    ];
  }

  /** A chat type over the game: on or off, and its color, one named swatch per color. */
  function colorRow(channel: ChatChannel): Node {
    const s = panel.settings;
    const shown = s.chatOverlayChannels[channel];
    const swatch = ([hex, name]: [string, string]) => {
      const on = hex === s.chatOverlayColors[channel];
      const swatchButton = h(
        "button",
        {
          class: "swatch",
          attrs: {
            type: "button",
            role: "radio",
            "aria-checked": on ? "true" : "false",
            "aria-label": name,
            title: name,
            disabled: !shown,
            "data-key": `chat-color-${channel}-${name.toLowerCase()}`,
          },
          on: { click: () => setChatOverlay({ colors: { ...s.chatOverlayColors, [channel]: hex } }) },
        },
        on ? "✓" : null,
      );
      // CSSOM, not a style attribute, so the strict CSP holds.
      swatchButton.style.backgroundColor = hex;
      return swatchButton;
    };
    return h(
      "div",
      { class: "chat-color" },
      h(
        "button",
        {
          class: "chat-pick",
          attrs: { type: "button", "aria-pressed": shown ? "true" : "false", "data-key": `chat-overlay-${channel}` },
          on: { click: () => setChatOverlay({ channels: { ...s.chatOverlayChannels, [channel]: !shown } }) },
        },
        h("span", { class: "check", attrs: { "aria-hidden": "true" } }, shown ? "✓" : ""),
        TAB_NAME[channel],
      ),
      h("div", { class: "swatches", attrs: { role: "radiogroup", "aria-label": `${TAB_NAME[channel]} color` } }, ...CHAT_COLORS.map(swatch)),
    );
  }

  /** A closed section the player opens for more, kept open through redraws. */
  function fold(title: string, ...children: (Node | null)[]): HTMLElement {
    // Kept from the click itself: "toggle" comes a moment later, and a redraw between the two would
    // close what the player just opened.
    const kept = () => panel.folds.set(title, !details.open);
    const summary = h("summary", { attrs: { "data-key": `fold-${title}` }, on: { click: kept } }, title, icon("chevron"));
    const details = h("details", { class: "fold" }, summary, h("div", { class: "fold-body" }, ...children));
    details.open = panel.folds.get(title) ?? false;
    details.addEventListener("toggle", () => panel.folds.set(title, details.open));
    return details;
  }

  /** Whether the HP and MP numbers are read, or why not. */
  function hpMpLine(status: Status): string {
    const r = status.hpMp;
    if (r !== null) return `${r.hp}/${r.maxHp} · ${r.mp}/${r.maxMp}`;
    switch (status.hpMpState) {
      case "off":
        return "Off";
      case "learning":
        return "Learning";
      case "reading":
        return "Reading";
      case "missing_digits":
        return "Learning, needs more kills";
      case "covered":
        return "Covered";
      case "not_found":
        return "Not in view";
    }
  }

  /** The map's name as MesoVibe last read it, or why it can't. */
  function mapLine(status: Status): Node | string {
    if (status.map === null) return "Looking…";
    const key = status.map.key;
    if (key === null) return "Minimap not in view";
    tracker.pictures.want([key]);
    return namePicture({ gameText: key, label: "The map's name, as MesoVibe read it" }, tracker.pictures);
  }

  function expLine(status: Status): string {
    const r = status.exp;
    if (r !== null) {
      const exp = r.exp === null ? "" : ` · ${r.expShown ? "" : "≈"}${formatDigits(r.exp)}`;
      return `${r.confirmed ? "✓ " : ""}Lv ${r.level ?? "?"}${exp} · ${formatPercent(r.pctHundredths)}`;
    }
    if (status.unreadable === "learning" || status.unreadable === "not_calibrated") return "Learning";
    return status.unreadable ? "Can't read it" : "Waiting";
  }

  function seesView(): Node[] {
    const status = panel.status;
    const reading = status?.reading === true && !panel.settings.safeMode;
    const row = (key: string, name: string, value: Node | string, mono = false) =>
      h("div", { class: "see-row", attrs: { "data-key": key } }, h("dt", {}, name), h("dd", mono ? { class: "mono" } : {}, value));
    const window = (state: string | null | undefined, when: string) =>
      state === "learning" ? "Learning" : state === "unsupported" ? "Not at this game size" : state === "not_found" ? "Not in view" : when;
    const game = status?.game;
    const shown = panel.snapshot !== null && reading;
    return [
      h(
        "section",
        { class: "block" },
        shown ? h("img", { class: "thumbnail", attrs: { src: panel.snapshot, alt: "The part of the game window MesoVibe read last" } }) : null,
        h(
          "dl",
          { class: "see-rows" },
          ...(reading && status !== null
            ? [
                row("sees-exp", "EXP bar", expLine(status), true),
                row("sees-hp-mp", "HP and MP", hpMpLine(status), status.hpMp !== null),
                row("sees-map", "Map", mapLine(status)),
                status.mesos ? row("sees-mesos", "Mesos", window(status.mesos, "When your inventory is open")) : null,
                status.slots ? row("sees-slots", "Quick slots", window(status.slots, "Reading")) : null,
                status.tooltips ? row("sees-item-names", "Item names", window(status.tooltips, "When you point at one")) : null,
                row("sees-chat", "Chat", "Whispers, party, friends"),
                row("sees-game", "Game size", game ? `${game.width}×${game.height}` : "?", true),
              ]
            : [row("sees-off", "Reading", panel.settings.safeMode ? "Off: Safe mode" : "Not yet")]),
        ),
        // Safe mode is turned on only in Settings; here, only the way back.
        panel.settings.safeMode ? button("Start reading", () => void setSafeMode(false), "primary", "sees-start") : null,
        h("p", { class: "never" }, h("b", {}, "Never"), " your keyboard, mouse, or the game's memory, files or network."),
        fold(
          "Every detail",
          h("p", {}, `EXP bar, HP, MP and quick slots: up to 4 times a second. The picture above is the exact part read, and stays ${keptHere(panel)}.`),
          h("p", {}, "Mesos: the whole game picture about once a second, and up to 4 times a second while your inventory, an NPC shop or storage is open. Only the mesos you carry, never the amount stored."),
          h("p", {}, "Map name: after a map change and every 30 seconds, as a picture."),
          h("p", {}, "Quick slots: which item each holds and when its count changes, to count the potions you drink."),
          panel.settings.priceLabel
            ? h("p", { attrs: { "data-key": "sees-tooltips" } }, "Item names: the item you point at while your inventory, equipment window, an NPC shop or storage is open, to show its price.")
            : null,
          h("p", {}, "Chat: whisper, party and friend lines, as pictures."),
        ),
      ),
    ].filter((node): node is HTMLElement => node !== null);
  }

  function lookSettings(): Node {
    // With no look saved yet (an install updated from before there was a choice), Dark shows as
    // chosen; picking it saves it, and ends the one-time line, like any other pick.
    return choice("Look", LOOKS, shownLook(panel.settings), "look", (next) => {
      if (next !== panel.settings.look) void setLook(next, "settings");
    });
  }

  /** The mini-HUD's corner, picked on a small picture of the game window. */
  function cornerSettings(): Node {
    return h(
      "div",
      { class: "setting-row" },
      h("span", { attrs: { id: "corner-name" } }, "Corner"),
      h(
        "div",
        { class: "corner-pick", attrs: { role: "radiogroup", "aria-labelledby": "corner-name" } },
        ...CORNERS.map(([corner, label]) =>
          h("button", {
            class: "corner",
            attrs: { type: "button", role: "radio", "aria-label": label, title: label, "aria-checked": panel.settings.miniHudCorner === corner ? "true" : "false", "data-key": `corner-${corner}` },
            on: { click: () => void setDisplay({ corner }) },
          }),
        ),
      ),
    );
  }

  function overGameSettings(): Node | null {
    const s = panel.settings;
    const prices = hinted(
      toggle(can(panel, "overlays") ? "Item prices" : "Show the item I point at in Prices", s.priceLabel, (on) => void setPriceLabel(on), "settings-price-label"),
      can(panel, "overlays") ? "The Free Market price of the item you point at, under its tooltip. Clicks go through it." : `${host.popOut ? "In the pop-out too. " : ""}With your inventory, equipment, a shop or storage open.`,
      "settings-price-label-hint",
    );
    if (!can(panel, "overlays")) return prices;
    return h(
      "section",
      { class: "block" },
      h("h2", { class: "label" }, "Over the game"),
      prices,
      hinted(
        toggle("Mini-HUD when there's no room", s.miniHud, (on) => void setDisplay({ miniHud: on }), "settings-hud"),
        "A small card with your rates and time to level. Clicks go through it.",
        "settings-hud-hint",
      ),
      s.dock && s.miniHud ? h("div", { class: "sub-settings" }, cornerSettings()) : null,
      ...chatOverGame(),
    );
  }

  function startupSettings(): Node {
    const startup = panel.startup;
    const os = panel.info?.os;
    return h(
      "div",
      { class: "startup" },
      hinted(
        toggle(
          "Open with MapleStory Classic",
          startup?.on ?? false,
          (on) => void setStartup(on),
          "settings-startup",
          startup === null || (startup.problem !== null && !startup.on),
        ),
        startupNote(os),
        "settings-startup-note",
      ),
      // Why the switch can't be turned on: something the player can act on, so it stays in view.
      startup?.problem
        ? h("p", { class: "text muted", attrs: { "data-key": "settings-startup-problem" } }, startup.problem)
        : null,
      // Safe mode reads nothing, not even whether the game is open.
      panel.settings.safeMode && startup?.on
        ? h(
            "p",
            { class: "text muted", attrs: { "data-key": "settings-startup-safe" } },
            `In Safe mode MesoVibe can't see the game start, so open it from its ${openFrom(os)}.`,
          )
        : null,
      panel.startupError !== null
        ? h(
            "p",
            { class: "text", attrs: { role: "alert", "data-key": "settings-startup-error" } },
            h("span", { class: "error-subject" }, "Open with MapleStory Classic didn't change. "),
            panel.startupError,
          )
        : null,
    );
  }

  /** The update line beside the version, in words for each state (app/src/updater.rs). */
  function updateWords(update: UpdateStatus): Node | string {
    switch (update.state) {
      case "idle":
      case "off":
        return "";
      case "checking":
        return "Checking…";
      case "upToDate":
        return "Up to date";
      case "downloading":
        return `Downloading ${update.version ?? ""}…`;
      case "ready":
        return `${update.version ?? ""} is ready`;
      case "installing":
        return `Restarting into ${update.version ?? ""}…`;
      case "failed":
        return h("span", {}, h("span", { class: "error-subject" }, "Update check failed. "), update.error ?? "");
    }
  }

  /** The version, whether it's the newest, and Check now or Restart. */
  function versionSettings(): Node {
    const update = panel.update;
    const updates = can(panel, "updates") && update !== null;
    const busy = !updates || ["checking", "downloading", "installing", "off"].includes(update.state);
    const check = h(
      "button",
      {
        class: "text-button",
        attrs: { type: "button", disabled: busy, "data-key": "settings-update-check" },
        on: {
          click: () => {
            if (panel.update !== null) panel.update = { ...panel.update, state: "checking" };
            paintView();
            void host.checkForUpdates();
          },
        },
      },
      "Check now",
    );
    return h(
      "div",
      { class: "setting-row" },
      h(
        "span",
        {},
        h("span", { class: "number" }, panel.info?.version ?? "?"),
        " ",
        updates ? h("span", { class: "muted", attrs: { "data-key": "settings-update-status" } }, updateWords(update)) : null,
      ),
      !updates ? null : update.state === "ready" ? restartButton("settings-update-restart") : check,
    );
  }

  function settingsView(): (Node | null)[] {
    return [
      h(
        "section",
        { class: "block" },
        lookSettings(),
        choice("Free Market", WORLDS, panel.settings.priceWorld, "settings-price-world", (world) => void setPriceWorld(world)),
        hinted(
          toggle("Auto-pause sessions", panel.summary?.autoPause ?? true, (on) => tracker.action(on ? "auto-on" : "auto-off"), "settings-auto", panel.summary === null),
          "Pauses after a minute with no EXP, and your next kill resumes. Ends a minute after you leave the map.",
          "settings-auto-hint",
        ),
        can(panel, "startup") ? startupSettings() : null,
        can(panel, "overlays")
          ? hinted(
              toggle("Stay beside the game", panel.settings.dock, (on) => void setDisplay({ dock: on }), "settings-dock"),
              "This panel sits against the game window and follows it, when there's room.",
              "settings-dock-hint",
            )
          : overGameSettings(),
        can(panel, "safeMode")
          ? hinted(toggle("Safe mode", panel.settings.safeMode, (on) => void setSafeMode(on), "settings-safe"), "MesoVibe reads nothing at all.", "settings-safe-hint")
          : null,
      ),
      can(panel, "overlays") ? overGameSettings() : null,
      h(
        "section",
        { class: "block" },
        h("h2", { class: "label" }, "MesoVibe"),
        versionSettings(),
        fold(
          "Privacy",
          h("p", {}, `Your data stays ${keptHere(panel)}.`),
          can(panel, "updates") ? h("p", {}, UPDATE_CHECK_NOTE) : null,
          h("p", { attrs: { "data-key": "settings-price-note" } }, PRICE_DOWNLOAD_NOTE),
        ),
        fold(
          "Credits",
          h("p", { attrs: { "data-key": "settings-price-credit" } }, "Prices: Cozy Markets (cozy.markets), which isn't part of MesoVibe and doesn't endorse it. Prices are estimates."),
          h(
            "p",
            {},
            "Item and map data: OSMS Data Explorer (osmsdataexplorer.com) under CC BY 4.0 (creativecommons.org/licenses/by/4.0), trimmed to item names, tabs, NPC prices and flags, map names and regions, and what Meat and Lemon restore.",
          ),
          h("p", {}, "Fonts: Atkinson Hyperlegible Next and Mono, Manrope, and Nunito, under the SIL Open Font License 1.1."),
          h("p", {}, "Open source (BSD-2-Clause): github.com/danielfang7/MesoVibe"),
          h("p", {}, "Not affiliated with or endorsed by Nexon. MapleStory is a trademark of Nexon."),
        ),
        h(
          "button",
          {
            class: "danger-link",
            attrs: { type: "button", "data-key": "settings-delete" },
            on: {
              click: () =>
                confirmDialog(
                  {
                    title: "Delete all history?",
                    deletes: ["Every past session and your All time totals."],
                    keeps: ["This session and your settings stay."],
                    confirmLabel: "Delete history",
                  },
                  () => tracker.action("delete-history"),
                ),
            },
          },
          "Delete all history…",
        ),
        h("p", { class: "muted" }, "Not affiliated with Nexon."),
      ),
    ];
  }

  /** The Chat view's note as last drawn. */
  let paintedChatNote: string | null | undefined;
  const dark = darkWatch();
  const fullScreen = fullScreenWatch();
  void host.onStatus((status) => {
    panel.status = status;
    pricesTab.setLearning(status.tooltips === "learning");
    panel.longDark = dark(status);
    panel.fullScreenUnread = fullScreen(status);
    if (status.exp?.confirmed) panel.lastReadAt = status.atMs;
    tracker.setCapture(captureState(status));
    tracker.setReaders(readersOf(status));
    if (!trackerHasMap && status.map !== null) {
      trackerHasMap = true;
      tracker.event({ type: "MapChanged", map_key: status.map.key }, status.atMs);
    }
    const bar = status.exp;
    if (!trackerHasBar && bar?.confirmed && bar.exp !== null) {
      trackerHasBar = true;
      tracker.event(
        {
          type: "ExpChanged",
          level: bar.level,
          exp: bar.exp,
          exp_shown: bar.expShown,
          pct_hundredths: bar.pctHundredths,
          needed: bar.needed,
        },
        status.atMs,
      );
    }
    paintStrip();
    if (panel.view === "chat") {
      // Statuses arrive four times a second; the Chat view repaints only when its note changes.
      const note = chatNote();
      if (note !== paintedChatNote) {
        paintedChatNote = note;
        redrawChat();
      }
      // Of the other views, only What MesoVibe sees shows the status. Settings isn't rebuilt
      // under the pointer four times a second, which would drop the hint it's showing.
    } else if (panel.view === "sees") redrawView();
  });
  void host.onChat(addChat);
  host.share?.onHelp((help) => {
    panel.shareHelp = help;
    paintStrip();
  });
  void host.chatHistory().then((lines) => {
    // Lines that came in meanwhile are already kept; the history goes before them.
    const known = new Set(panel.chat.map((line) => line.id));
    panel.chat = [...lines.filter((line) => !known.has(line.id)), ...panel.chat].slice(-KEEP_LINES);
    redrawChat();
  });
  void host.onGameEvent((event, atMs) => {
    if (event.type === "ExpChanged") trackerHasBar = true;
    if (event.type === "MapChanged") trackerHasMap = true;
    tracker.event(event, atMs);
  });
  void host.onSnapshot((png) => {
    panel.snapshot = png;
    if (panel.view === "sees") redrawView();
  });
  window.setInterval(() => {
    if (panel.notice !== null && Date.now() > panel.notice.until) {
      panel.notice = null;
      paintStrip();
    }
    const look = panel.lookNotice;
    if (look !== null && look !== "due" && Date.now() > look.onUntil) {
      panel.lookNotice = null;
      paintLook();
    }
  }, 1000);
  void host.appInfo().then((info) => {
    panel.info = info;
    paintStrip();
    redrawSettings();
  });
  void host.startup().then((startup) => {
    panel.startup = startup;
    redrawSettings();
  });
  const setUpdate = (update: UpdateStatus) => {
    panel.update = update;
    paintStrip();
    redrawSettings();
  };
  void host.onUpdateStatus(setUpdate);
  void host.updateStatus().then(setUpdate);
  void host.onPriceStatus((status) => pricesTab.setStatus(status));
  void host.onPricePointed((pointed) => pricesTab.pointed(pointed));
  void host.priceStatus().then((status) => pricesTab.setStatus(status));
  // Keys reach MesoVibe only while its own panel has focus, never from the game.
  document.addEventListener("keydown", (event) => {
    if (panel.view === "prices") pricesTab.key(event);
  });

  show("session");
  paintStrip();
}

async function boot(): Promise<void> {
  try {
    host = await connect();
    shell(await host.settings());
  } catch (error) {
    replace(root, h("p", { class: "state error" }, `MesoVibe couldn't start its panel: ${String(error)}`));
  }
}

append(root);
void boot();
