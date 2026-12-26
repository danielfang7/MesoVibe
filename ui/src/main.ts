// The side panel: the session strip (the reading's status, Pause, Reset and End, and notices) over
// one view, beside the rail. The Session view opens with the Session overview, drawn here from the
// Session Tracker's summary: the map, the recent pace and time to level, the session's own rate and
// EXP, and its bookkeeping. Then the Loot, Prices, Chat (the Chat Hub), Settings and "What MesoVibe
// sees" views. Every word on screen is a text node, never parsed HTML.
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
import { PluginHost, confirmDialog, namePicture, renderView } from "./plugins.js";
import type { Folds } from "./plugins.js";
import { PricesTab, WORLDS } from "./prices.js";
import { readersOf } from "./readers.js";

type ViewName = "session" | "loot" | "prices" | "chat" | "sees" | "settings";

/** The Session Tracker's history table, which the browser version lays across a wide tab. */
const isPastSessions = (node: ViewNode | undefined) => node?.kind === "section" && node.title === "Past sessions";

/** Each view's name and icon, in the rail and over the view. */
const VIEWS: Record<ViewName, [string, IconName]> = {
  session: ["Session", "session"],
  loot: ["Loot", "loot"],
  prices: ["Prices", "prices"],
  chat: ["Chat", "chat"],
  settings: ["Settings", "settings"],
  sees: ["What MesoVibe sees", "sees"],
};

/**
 * The browser version's page. A wide tab lays the panel out as a dashboard (style.css, "the
 * browser version's page"), so its Session view keeps the bookkeeping and Past sessions apart from
 * the overview to give them columns of their own. The app's panel is unchanged.
 */
const WEB = import.meta.env.MODE === "web";

const CHANNELS: ChatChannel[] = ["whisper", "party", "friend"];
const TAB_NAME: Record<ChatChannel, string> = { whisper: "Whispers", party: "Party", friend: "Friends" };
const NO_LINES: Record<ChatChannel, string> = {
  whisper: "No whispers yet.",
  party: "No party chat yet.",
  friend: "No friend chat yet.",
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
  ["left", "Left side"],
  ["above-chat", "Above chat"],
  ["right", "Right side"],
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

/** What "Open with MapleStory Classic" does (app/src/presence.rs). */
function startupNote(os: string | undefined): string {
  return os === "macos"
    ? "MesoVibe starts when you log in and waits in the Dock. When MapleStory Classic starts, MesoVibe opens with it. Closing the panel keeps MesoVibe waiting; click its Dock icon to open it again, or Quit from the Dock."
    : "MesoVibe starts when you log in and waits in the system tray. When MapleStory Classic starts, MesoVibe opens with it. Closing the panel keeps MesoVibe waiting; quit from its system tray icon.";
}

/** What the update check sends, in Settings > About. */
const UPDATE_CHECK_NOTE =
  "Once a day MesoVibe asks GitHub whether a newer version is out. The request carries nothing about you or the game; GitHub sees your IP address, as any website does. An update installs only when you choose Restart to update.";

/** What the price download sends, in Settings > About (app/src/prices.rs). */
const PRICE_DOWNLOAD_NOTE =
  "A few times a day MesoVibe downloads Free Market prices from mesovibe.com. The request carries nothing about you or the game; the server sees your IP address, as any website does. Prices come from Cozy Markets, which isn't part of MesoVibe.";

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
  helpOpen: boolean;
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
  /** Why the last "Restart to update" didn't install. */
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
  /**
   * The Session overview's two Hide details / Show details: both open at first. Only what's shown
   * changes; the session counts on. Kept through live readings and view changes, and the
   * bookkeeping's own choice is kept while the overview is closed.
   */
  open: { overview: boolean; books: boolean };
  /** The tracker's folding sections (Past sessions) as the player left them, by title. */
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

/**
 * The session strip's first line: whether MesoVibe is reading the game, and if not, why; while it
 * reads, whether the session is running or paused.
 */
function statusLine(panel: Panel): { text: string; tone: "live" | "idle" | "paused" | "warn" | "danger" } {
  const status = panel.status;
  if (panel.settings.safeMode) return { text: "Safe mode: MesoVibe isn't reading the game.", tone: "idle" };
  // In a browser, MesoVibe reads only a window the player shares.
  if (panel.shareHelp?.text) return { text: panel.shareHelp.text, tone: panel.shareHelp.tone };
  if (status === null || !status.reading) return { text: "Starting…", tone: "idle" };
  switch (status.state) {
    case "off":
      return { text: "Not reading the game.", tone: "idle" };
    case "no_game":
      return { text: "Looking for MapleStory Classic…", tone: "idle" };
    case "paused":
      return { text: "Paused while the game is minimized or hidden.", tone: "idle" };
    case "blocked":
      return { text: "Can't capture the game window.", tone: "danger" };
    case "capturing":
      break;
  }
  // Dark for a moment is a map change's fade. Dark for long, MesoVibe isn't seeing the HUD. The
  // watch keeps a dark spell through ticks that brought no new frame, which say nothing either way.
  if (panel.fullScreenUnread) {
    return { text: "Can't read the game in Full Screen at this size. In the game's Options > Graphics, try windowed or 1366×768.", tone: "warn" };
  }
  if (panel.longDark) return { text: "Can't see the EXP bar. If you play in Full Screen, try windowed.", tone: "warn" };
  switch (status.unreadable) {
    case "learning":
    case "not_calibrated":
      return {
        text: "Learning your EXP bar from your first few EXP gains. Only the first time: after that it reads at once.",
        tone: "live",
      };
    case "hud_not_found":
    case "no_text":
    case "unknown_glyph":
    case "garbled":
      return { text: "Can't see the EXP bar. Is something covering it?", tone: "warn" };
    case "unsupported_size":
    case "unsupported_scale":
      return { text: "MesoVibe can't read the game at this size yet. Try windowed, up to 1366×768.", tone: "warn" };
  }
  // Past a million EXP the bar shows only the percent, so a new install can't tell the level until
  // the next level-up, and nothing counts until then. The help row under the strip asks for it.
  if (status.askLevel) return { text: "Enter your level to start counting EXP.", tone: "warn" };
  // On a new install the digits' shapes read the bar before any EXP gain, but the session counts a
  // reading only once the bar's own changes confirm it: a few gains, or late in a level a percent
  // or two. Say so, rather than "Reading game" with no level or rate showing.
  const bar = status.exp;
  if (bar !== null && !bar.confirmed) {
    const pct = formatPercent(bar.pctHundredths);
    return {
      text:
        bar.level === null
          ? `Reading ${pct}. Grinding a percent or two confirms it. Only the first time.`
          : `Reading Lv ${bar.level}, ${pct}. Your first few EXP gains confirm it. Only the first time.`,
      tone: "live",
    };
  }
  // All's well with the reading: the strip says where the session is, while the tracker runs. A
  // crashed tracker's last summary is stale, so it says nothing about the session.
  const summary = panel.crashed === null ? panel.summary : null;
  if (summary?.paused) return { text: summary.autoPaused ? "Paused: no EXP for a minute" : "Session paused", tone: "paused" };
  if (summary?.canPause) return { text: "Session in progress", tone: "live" };
  return { text: "Reading game", tone: "live" };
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
    helpOpen: false,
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
    open: { overview: true, books: true },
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
   * In a browser that can: the mini-HUD in a small window that stays on top of the game, opened
   * and closed here. The same button says what a press does next.
   */
  const popOutButton = (popOut: PopOutHost) => {
    let open = false;
    const show = () => {
      popOutAction.replaceChildren(icon("pop-out"), open ? "Pop in" : "Pop out");
      popOutAction.title = open
        ? "Close the mini-HUD window"
        : "Your EXP/hr, mesos/hr and time to level in a small window that stays on top of the game";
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
  const endButton = actionButton("strip-end", "End the session and save it to Past sessions (you can undo it)", sessionAction("end"));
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
            levelTyped = "Type your level as a number, like 71.";
          } else {
            levelTyped = null;
            void host.teachLevel(level).catch(() => {});
          }
          paintLevelError(true);
        },
      },
    },
    h("p", {}, "Past a million EXP, the status bar in the game shows only the percent, so MesoVibe can't tell your level until you level up. Enter it once and MesoVibe learns it from there."),
    h(
      "div",
      { class: "level-field" },
      h("label", { class: "label", attrs: { for: "level-input" } }, "Your level"),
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
          ? "That doesn't match the level on your status bar. Check it and try again."
          : why === "not_seen"
            ? "MesoVibe can't see the level on your status bar. Move the mouse away from it and try again."
            : "");
    levelError.hidden = levelError.textContent === "";
  }
  const lookSlot = h("div", { class: "notice", attrs: { role: "status", "aria-live": "polite", "data-key": "strip-look" } });
  const helpSlot = h("div", { class: "help" });
  const strip = h(
    "header",
    { class: "strip", attrs: { "aria-label": "Session", tabindex: "-1" } },
    statusRow,
    helpSlot,
    sessionActions,
    noticeSlot,
    closeOutSlot,
    lookSlot,
    updateSlot,
  );
  statusRow.append(dot, statusText);
  if (host.popOut !== undefined) statusRow.append(popOutButton(host.popOut));

  // The Session overview's parts, built once and updated in place, so live readings never close a
  // section or take the keyboard's place.
  /**
   * A divider heading's Hide details / Show details. Its words say what it does; screen readers
   * also hear which section, as there are two.
   */
  const disclosure = (key: string, controls: string, section: string, flip: () => void) => {
    const words = h("span", {});
    const button = h(
      "button",
      { class: "splitter-toggle", attrs: { type: "button", "aria-controls": controls, "data-key": key }, on: { click: flip } },
      words,
      h("span", { class: "visually-hidden" }, ` of ${section}`),
      icon("chevron"),
    );
    return { button, words };
  };
  const overviewToggle = disclosure("overview-toggle", "session-overview-body", "the session overview", () => {
    panel.open.overview = !panel.open.overview;
    paintOpen();
  });
  const booksToggle = disclosure("books-toggle", "session-books-body", "the session bookkeeping", () => {
    panel.open.books = !panel.open.books;
    paintOpen();
  });
  const mapName = h("span", { class: "map-name" });
  const playTime = h("span", {});
  const mapline = h(
    "div",
    { class: "mapline" },
    h("span", { class: "map-pin", attrs: { "aria-hidden": "true" } }),
    h("div", {}, h("span", { class: "meta" }, "Current map"), mapName),
    h(
      "span",
      { class: "session-time", attrs: { title: "Time played this session" } },
      icon("clock"),
      h("span", { class: "visually-hidden" }, "Time played "),
      playTime,
    ),
  );
  const hero = h("span", { class: "number-hero" });
  const heroBox = h("div", { class: "hero" }, hero, h("span", { class: "hero-unit" }, "EXP / hr"));
  const heroEmpty = h("p", { class: "hero-empty" });
  const paceStale = h("p", { class: "pace-stale" });
  const eta = h("strong", { class: "eta" });
  const levelFrom = h("span", {});
  const levelTo = h("b", {});
  const etaRow = h(
    "div",
    { class: "eta-row" },
    h("div", {}, h("span", { class: "meta" }, "Est. time to level"), eta),
    h("div", { class: "level-next" }, levelFrom, icon("level-up"), h("span", { class: "visually-hidden" }, " to "), levelTo),
  );
  const toGo = h("span", { class: "number" });
  const toGoRow = h("div", { class: "to-go" }, h("span", { class: "meta" }, "EXP to go"), toGo);
  const pace = h(
    "section",
    { class: "pace", attrs: { "aria-label": "Recent leveling pace" } },
    h("div", { class: "pace-label" }, h("span", { class: "meta" }, "Recent pace"), h("span", { class: "meta pace-window" }, "Last 5 min")),
    heroBox,
    heroEmpty,
    paceStale,
    etaRow,
    toGoRow,
  );
  const overallRate = h("span", {});
  const gained = h("strong", { class: "exp-gained" });
  const overall = h(
    "div",
    { class: "overall" },
    h("div", { class: "overall-icon", attrs: { "aria-hidden": "true" } }, icon("session")),
    h("div", {}, h("span", { class: "meta" }, "Overall session rate"), h("strong", {}, overallRate, h("span", { class: "unit" }, "EXP / hr"))),
    h("div", { class: "overall-divider", attrs: { "aria-hidden": "true" } }),
    h("div", {}, h("span", { class: "meta" }, "EXP gained"), gained),
  );
  const overallExtra = h("p", { class: "overall-extra" });
  // Asks for the inventory once the meso total is a couple of minutes old, so Mesos picked up keeps up.
  const bookRemind = h("p", { class: "book-remind" });
  const bookRows = h("dl", { class: "book-rows" });
  const mesosPace = h("span", { class: "number" });
  const potionsPace = h("span", { class: "number" });
  const bookFoot = h(
    "div",
    { class: "book-foot" },
    h("div", {}, h("span", { class: "meta" }, "Mesos pace"), mesosPace),
    h("div", {}, h("span", { class: "meta" }, "Potions"), potionsPace),
  );
  const booksEmpty = h("p", { class: "books-empty" });
  const booksBody = h("div", { class: "books", attrs: { id: "session-books-body" } }, bookRemind, bookRows, booksEmpty, bookFoot);
  // In the app the bookkeeping sits inside the overview, under its own smaller heading. In the
  // browser version it's a section of its own, so a wide tab can give it a column.
  const booksHead = h(
    "div",
    { class: "splitter" },
    h(WEB ? "h2" : "h3", { class: "splitter-heading", attrs: WEB ? { id: "session-books-title" } : {} }, icon("book"), "Session bookkeeping"),
    booksToggle.button,
  );
  const overviewBody = h(
    "div",
    { class: "overview-body", attrs: { id: "session-overview-body" } },
    mapline,
    pace,
    overall,
    overallExtra,
    ...(WEB ? [] : [booksHead, booksBody]),
  );
  const overview = h(
    "section",
    { class: "overview", attrs: { "aria-labelledby": "session-overview-title" } },
    h(
      "div",
      { class: "splitter" },
      h("h2", { class: "splitter-heading", attrs: { id: "session-overview-title" } }, icon("session"), "Session overview"),
      overviewToggle.button,
    ),
    overviewBody,
  );
  /** The Session Tracker's own view, under the overview. */
  const sessionRest = h("div", { class: "session-rest" });
  /**
   * The browser version's Session view: the overview, then a column with the bookkeeping and the
   * tracker's Potions and Loot, then Past sessions across the whole width. In order, so a narrow
   * tab reads the same as the app.
   */
  const sessionSide = WEB
    ? h(
        "div",
        { class: "session-side" },
        h("section", { class: "books-section", attrs: { "aria-labelledby": "session-books-title" } }, booksHead, booksBody),
        sessionRest,
      )
    : sessionRest;
  const sessionBelow = h("div", { class: "session-rest session-below" });

  /** Opens and closes the overview's two sections, as the player last chose. */
  function paintOpen(): void {
    for (const [toggle, body, open] of [
      [overviewToggle, overviewBody, panel.open.overview],
      [booksToggle, booksBody, panel.open.books],
    ] as const) {
      body.hidden = !open;
      toggle.button.setAttribute("aria-expanded", open ? "true" : "false");
      toggle.words.textContent = open ? "Hide details" : "Show details";
    }
  }
  paintOpen();

  // A tab stop of its own, so a view with nothing to press in it (What MesoVibe sees) still scrolls
  // from the keyboard.
  const view = h("main", { class: "view", attrs: { tabindex: "0" } });
  /** A view's title over it: its icon and name, a fine rule under them. */
  const viewTitle = (name: ViewName) =>
    h("div", { class: "splitter" }, h("h1", { class: "splitter-heading" }, icon(VIEWS[name][1]), VIEWS[name][0]));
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
      h("span", { class: "rail-label", attrs: { "aria-hidden": "true" } }, label),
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

  const tracker = new PluginHost(
    "session-tracker",
    "Session Tracker",
    host,
    {
      render: (page) => {
        const shown = page === null ? panel.view === "session" || panel.view === "loot" : panel.view === (page ?? "session");
        if (shown) paintView();
      },
      summary: (summary) => {
        const turned = panel.summary?.autoPause !== summary?.autoPause;
        panel.summary = summary;
        paintStrip();
        // Settings shows the tracker's own setting, so it follows a change the tracker made.
        if (turned && panel.view === "settings") paintView();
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
    panel.helpOpen = false;
    paintStrip();
    paintView();
  };

  /** "Restart to update": MesoVibe restarts into the new version, so this only returns when it couldn't. */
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
  const restartButton = (key: string) => button("Restart to update", () => void installUpdate(), "secondary", key);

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
      replace(updateSlot, h("div", { class: "notice-body" }, h("span", {}, `MesoVibe ${update.version} is ready.`), restartButton("strip-update-restart")));
    } else if (update?.state === "installing" && update.version !== null) {
      replace(updateSlot, h("div", { class: "notice-body" }, h("span", {}, `Restarting into MesoVibe ${update.version}…`)));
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

  /** "Prices next to item tooltips": the price label over the game. */
  const setPriceLabel = async (on: boolean) => {
    panel.settings = await host.setPriceLabel(on);
    pricesTab.setPointing(panel.settings.priceLabel && !panel.settings.safeMode);
    if (panel.view === "settings" || panel.view === "sees") paintView();
  };

  /**
   * Light or Dark, from Settings > Display or the one-time line. The page changes at once, with no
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
              { class: "notice-body wrap" },
              h("span", {}, "MesoVibe has a brighter look."),
              button("Try it", () => void setLook("light", "notice"), "secondary", "look-try"),
              h("button", { class: "text-button", attrs: { type: "button", "data-key": "look-keep-dark" }, on: { click: () => void setLook("dark", "notice") } }, "Keep dark"),
            )
          : h("div", { class: "notice-body" }, h("span", {}, "Light look on. Change it in Settings > Display.")),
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
      if (redrawn.length > 0 && panel.view === "chat") paintChat();
      return;
    }
    panel.chat = [...panel.chat, ...lines].slice(-KEEP_LINES);
    for (const line of lines) {
      if (line.continues) continue;
      if (panel.view !== "chat" || panel.chatTab !== line.channel) panel.unread[line.channel] += 1;
    }
    paintRail();
    if (panel.view === "chat") paintChat();
  }

  /** Repaints the Chat view, staying at the newest line if the player was there. */
  function paintChat(): void {
    const atBottom = view.scrollTop + view.clientHeight >= view.scrollHeight - 8;
    const top = view.scrollTop;
    paintView();
    view.scrollTop = atBottom ? view.scrollHeight : top;
  }

  /** The share's lines and buttons under the strip's status line, in a browser. */
  function shareHelpView(share: ShareHelp): HTMLElement {
    const actions = share.actions.map((action) => button(action.label, action.act, action.primary ? "primary" : "secondary", action.key));
    return h(
      "div",
      { class: "help-body" },
      ...share.body.map((line) => h("p", {}, line)),
      actions.length === 0 ? null : h("div", { class: "actions" }, ...actions),
    );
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
    const helpKey = JSON.stringify([
      panel.settings.safeMode,
      blocked,
      panel.helpOpen,
      blocked ? (status?.error ?? null) : null,
      // The macOS "Open System Settings" button depends on them, and app info can arrive late.
      panel.info?.os ?? null,
      can(panel, "privacySettings"),
      share === null ? null : [share.body, share.actions.map((action) => action.key)],
      status?.state === "capturing" && Boolean(status.askLevel),
    ]);
    if (helpKey !== paintedHelp) {
      paintedHelp = helpKey;
      const helpHadFocus = helpSlot.contains(document.activeElement);
      replace(
        helpSlot,
        // Safe mode is turned on only in Settings, so a new player isn't offered it before
        // MesoVibe has had a chance to read the game; the strip offers the way back.
        panel.settings.safeMode
          ? h("div", { class: "actions" }, button("Start reading", () => void setSafeMode(false), "primary", "start-reading"))
          : share !== null && (share.body.length > 0 || share.actions.length > 0)
            ? shareHelpView(share)
            : blocked
              ? h(
                  "div",
                  {},
                  panel.helpOpen
                    ? h(
                        "div",
                        { class: "help-body" },
                        h("p", {}, status?.error ?? "Capture stopped."),
                        h(
                          "div",
                          { class: "actions" },
                          panel.info?.os === "macos" && can(panel, "privacySettings")
                            ? button("Open System Settings", () => void host.openPrivacySettings(), "primary", "help-open")
                            : null,
                          button("Try again", () => void host.retry(), "secondary", "help-retry"),
                        ),
                      )
                    : h(
                        "div",
                        { class: "actions" },
                        button(
                          "How to fix",
                          () => {
                            panel.helpOpen = true;
                            paintStrip();
                          },
                          "primary",
                          "help-how",
                        ),
                      ),
                )
              : status?.state === "capturing" && Boolean(status.askLevel)
                ? levelForm
                : null,
      );
      // Start reading removes itself; keep the keyboard place in the strip, as End and Reset do.
      if (helpHadFocus && !helpSlot.contains(document.activeElement)) strip.focus({ preventScroll: true });
    }
    paintLevelError();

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
    sessionActions.hidden =
      panel.settings.safeMode ||
      blocked ||
      panel.crashed !== null ||
      !(summary?.canReset || summary?.canEnd || summary?.canPause);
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
      replace(closeOutSlot, due === null ? null : h("div", { class: "notice-body" }, h("span", {}, `Sell your loot at a shop by ${by} to add it to this session.`)));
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
    replace(
      mapName,
      known
        ? namePicture({ gameText: key, label: "The map you're on, as MesoVibe read it" }, tracker.pictures)
        : state === "looking"
          ? "Looking for the minimap…"
          : state === "unread"
            ? "Keep the minimap in view to read its name"
            : "—",
    );
  }

  /** The bookkeeping as last drawn. */
  let paintedBooks = "";
  /**
   * The bookkeeping: mesos picked up and loot sold, any big jumps counted, the potions' cost, and
   * the net they add up to, each "—" while it isn't known; then mesos/hr and potions/hr. Over them,
   * once the meso total is a couple of minutes old, a quiet pulse asks for the inventory.
   */
  function paintBooks(books: SessionBooks | null, started: boolean): void {
    const lootPerHour = panel.summary?.lootPerHour ?? null;
    const paused = panel.summary?.paused === true;
    const key = JSON.stringify([books, started, lootPerHour, paused]);
    if (key === paintedBooks) return;
    paintedBooks = key;
    const row = (label: string, value: string, tone: "gain" | "cost" | "unknown", title?: string) =>
      h("div", { class: "book-row" }, h("dt", {}, label), h("dd", { class: tone, attrs: { title } }, value));
    const gain = (n: number | null): [string, "gain" | "unknown"] =>
      n === null ? ["—", "unknown"] : n === 0 ? ["0", "unknown"] : [`+${formatDigits(n)}`, "gain"];
    bookRemind.hidden = books?.mesosDue !== true;
    bookRemind.textContent = books?.pickedUp == null ? "Open your inventory to count mesos picked up" : "Open your inventory to update mesos picked up";
    if (books === null) {
      replace(bookRows);
      booksEmpty.textContent = started ? "No mesos or potions counted this session." : "Mesos and potions add up here once your session starts.";
      bookFoot.hidden = true;
      return;
    }
    booksEmpty.textContent = "";
    bookFoot.hidden = false;
    // The grind's own result first, mesos picked up less what potions cost, then what selling the
    // loot added, which comes later, in town.
    const rows: HTMLElement[] = [row("Mesos picked up", ...gain(books.pickedUp))];
    // Pot cost/hr is a lower bound only for maybe uses: it's over the time potions were counted.
    const atLeast = books.potionsAtLeast ? "+" : "";
    // The cost itself is also short of the session's when potions went uncounted for a while.
    const short = potionsShort(books);
    const plus = short === null ? "" : "+";
    rows.push(
      books.potions === null
        ? row("Potion expense", "—", "unknown")
        : row(
            "Potion expense",
            books.potions === 0 ? `0${plus}` : `−${formatDigits(books.potions)}${plus}`,
            books.potions === 0 ? "unknown" : "cost",
            short === null ? undefined : `At least ${formatDigits(books.potions)}: ${short}`,
          ),
    );
    rows.push(row("Loot sold", ...gain(books.sold)));
    if (books.counted > 0) rows.push(row("Big jumps counted", ...gain(books.counted)));
    // The net leaves the potions out, and says so, while their cost isn't known.
    const net = netCell(books, formatDigits);
    rows.push(h("div", { class: "book-total" }, h("dt", {}, net.label), h("dd", { class: net.tone, attrs: { title: net.title } }, net.text)));
    replace(bookRows, ...rows);
    mesosPace.textContent = lootPerHour === null ? "—" : `${formatCompact(lootPerHour)} / hr`;
    // An old or paused mesos/hr never looks current: muted, with why in its tooltip.
    const old = lootPerHour !== null && (books.mesosStale || paused);
    mesosPace.classList.toggle("stale", old);
    mesosPace.title = old ? (paused ? "Paused" : "From a meso total over 15 minutes old: open your inventory to update") : "";
    potionsPace.textContent = books.potionsPerHour === null ? "—" : `${formatCompact(books.potionsPerHour)}${atLeast} / hr`;
  }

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
   * The Session overview: the map and play time; the recent pace (the last 5 minutes' EXP/hr), the
   * time to level and the EXP to go; the session's own EXP/hr and EXP gained; then the
   * bookkeeping. Nothing here is a guess: a figure not known yet is a dash or a line saying why.
   */
  function paintOverview(stale: boolean): void {
    const summary = panel.summary;
    const status = panel.status;
    overview.hidden = panel.crashed !== null;
    const paused = summary?.paused === true;
    // A stale or paused session's figures stand still: muted, never re-colored.
    overview.classList.toggle("dim", stale);
    overview.classList.toggle("paused", paused);
    paintMap();
    const started = (summary?.expGained ?? 0) > 0 || summary?.expPerHour != null;
    playTime.textContent = started && summary !== null ? playClock(summary.activeMs) : "—";

    // The recent pace: no gain in the last 5 minutes is a rate of 0, not an unknown, once the
    // session has a rate (as on the mini-HUD).
    const recent = summary?.recentExpPerHour ?? (summary?.expPerHour != null ? 0 : null);
    if (recent === null) {
      heroBox.hidden = true;
      const capturing = !panel.settings.safeMode && status?.state === "capturing";
      heroEmpty.textContent = paused
        ? summary?.autoPaused
          ? "Paused: no EXP for a minute"
          : "Session paused"
        : summary?.lootOnly
          ? "Pickups only so far. Your rate starts with your first EXP gain."
          : (summary?.expGained ?? 0) > 0
            ? "Your rate appears after a few seconds of play."
            : summary?.level == null && !capturing
              ? "Waiting for the game. Your session starts with your first EXP gain."
              : "Your session starts with your first EXP gain.";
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

    const level = summary?.level ?? null;
    etaRow.hidden = level === null;
    if (level !== null) {
      const minutes = summary?.minutesToLevel ?? null;
      eta.textContent = minutes === null ? "—" : formatMinutes(minutes);
      // The tracker times the level at the session's own rate, the one under the pace.
      eta.title = minutes === null || summary?.expPerHour == null ? "" : `At your session rate of ${formatExpRate(summary.expPerHour)} EXP/hr`;
      levelFrom.textContent = `Lv ${level}`;
      levelTo.textContent = `Lv ${level + 1}`;
    }
    // Worked out from the percent alone, the EXP to go is within a hundredth of a percent.
    const left = level === null ? null : (summary?.expToGo ?? null);
    toGoRow.hidden = left === null;
    toGo.textContent = left === null ? "" : `${summary?.expToGoApprox ? "≈" : ""}${formatDigits(left)}`;
    toGo.title = left !== null && summary?.expToGoApprox ? "Worked out from your EXP percent, so close but not exact" : "";

    overall.hidden = !started;
    overallRate.textContent = summary?.expPerHour == null ? "—" : formatExpRate(summary.expPerHour);
    overallRate.title = summary?.expPerHour == null ? "" : `${formatDigits(summary.expPerHour)} EXP per hour over the session`;
    gained.textContent = formatDigits(summary?.expGained ?? 0);
    const ups = summary?.levelUps ?? 0;
    const lost = summary?.expLost ?? 0;
    const extra = [ups > 0 ? `${ups} level-up${ups === 1 ? "" : "s"}` : null, lost > 0 ? `${formatDigits(lost)} EXP lost` : null].filter(
      (part) => part !== null,
    );
    overallExtra.textContent = extra.join(" · ");
    overallExtra.hidden = !started || extra.length === 0;
    paintBooks(summary?.books ?? null, started);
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
      case "session": {
        // The overview is kept whole, its sections open or closed as the player left them; only the
        // tracker's view under it is drawn again.
        if (WEB) {
          if (!view.contains(overview)) replace(view, overview, sessionSide, sessionBelow);
          // Drawn in one go, so each section keeps the key it has in the app, then Past sessions
          // goes under the columns.
          const drawn = trackerView(tracker.view);
          const below = panel.crashed === null ? drawn.filter((_, i) => isPastSessions(tracker.view[i])) : [];
          replace(sessionRest, ...drawn.filter((node) => !below.includes(node)));
          replace(sessionBelow, ...below);
          break;
        }
        if (!view.contains(overview)) replace(view, overview, sessionRest);
        replace(sessionRest, ...trackerView(tracker.view));
        break;
      }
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
    if (panel.settings.safeMode || status?.reading === false) return "MesoVibe isn't reading the game, so no new chat comes in.";
    if (status === null || status.state !== "capturing") return null;
    switch (status.chat) {
      case "not_found":
        return "Can't see the chat box. Is it hidden or covered?";
      case "scrolled_back":
        return "You've scrolled back in the game's chat. New lines come in again once it's back at the bottom.";
      case "unsupported":
        return "MesoVibe can't read the chat at this game size yet.";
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
        if (panel.view === "chat") paintChat();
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
      if (message.gapBefore) items.push(h("li", { class: "chat-gap" }, "Some lines may be missing here."));
      items.push(
        h("li", { class: "chat-message" }, h("span", { class: "chat-time number" }, clockTime(message.atMs)), messageText(message)),
      );
    }
    const s = panel.settings;
    const pick = (channel: ChatChannel) =>
      h(
        "button",
        {
          class: "segment",
          attrs: {
            type: "button",
            "aria-pressed": s.chatOverlayChannels[channel] ? "true" : "false",
            "data-key": `chat-overlay-${channel}`,
          },
          on: {
            click: () => setChatOverlay({ channels: { ...s.chatOverlayChannels, [channel]: !s.chatOverlayChannels[channel] } }),
          },
        },
        // A check as well as the pressed look: several can be on at once.
        s.chatOverlayChannels[channel] ? `✓ ${TAB_NAME[channel]}` : TAB_NAME[channel],
      );
    return [
      h(
        "section",
        { class: "block", attrs: { "aria-label": "Chat" } },
        tabs,
        note === null ? null : h("p", { class: "state", attrs: { role: "status" } }, note),
        shown.length === 0
          ? h("p", { class: "state empty" }, `${NO_LINES[tab]} Whispers, party and friend chat land here, away from megaphones.`)
          : h("ol", { class: "chat-log", attrs: { "aria-label": `${CHANNEL_NAME[tab]} messages` } }, ...items),
      ),
      can(panel, "overlays")
        ? h(
            "section",
            { class: "block" },
            h("h2", { class: "label" }, "Over the game"),
            toggle("Show chat over the game", s.chatOverlay, (on) => setChatOverlay({ on }), "chat-overlay"),
            s.chatOverlay ? positionPicker() : null,
            s.chatOverlay
              ? h("div", { class: "segmented chat-picks", attrs: { role: "group", "aria-label": "Chat over the game" } }, ...CHANNELS.map(pick))
              : null,
            s.chatOverlay ? h("div", { class: "chat-colors" }, ...CHANNELS.map(colorRow)) : null,
          )
        : null,
    ];
  }

  /** Where chat sits over the game: on the game's chat box, or in a box at either side. */
  function positionPicker(): Node {
    const s = panel.settings;
    return h(
      "div",
      { class: "segmented chat-positions", attrs: { role: "radiogroup", "aria-label": "Where chat sits over the game" } },
      ...CHAT_POSITIONS.map(([position, label]) => {
        const hook = `chat-position-${position}`;
        return h(
          "button",
          {
            class: "segment",
            attrs: {
              type: "button",
              role: "radio",
              "aria-checked": s.chatOverlayPosition === position ? "true" : "false",
              "data-key": hook,
            },
            on: { click: () => setChatOverlay({ position }) },
          },
          label,
        );
      }),
    );
  }

  /** A chat type's color over the game: one swatch per color, named. */
  function colorRow(channel: ChatChannel): Node {
    const s = panel.settings;
    const chosen = CHAT_COLORS.find(([hex]) => hex === s.chatOverlayColors[channel]);
    const swatch = ([hex, name]: [string, string]) => {
      const on = hex === s.chatOverlayColors[channel];
      const hook = `chat-color-${channel}-${name.toLowerCase()}`;
      const button = h(
        "button",
        {
          class: "swatch",
          attrs: {
            type: "button",
            role: "radio",
            "aria-checked": on ? "true" : "false",
            "aria-label": name,
            title: name,
            "data-key": hook,
          },
          on: { click: () => setChatOverlay({ colors: { ...s.chatOverlayColors, [channel]: hex } }) },
        },
        on ? "✓" : null,
      );
      // CSSOM, not a style attribute, so the strict CSP holds.
      button.style.backgroundColor = hex;
      return button;
    };
    return h(
      "div",
      { class: "chat-color" },
      h("span", { class: "chat-color-name" }, TAB_NAME[channel], chosen === undefined ? null : h("span", { class: "muted" }, ` · ${chosen[1]}`)),
      h("div", { class: "swatches", attrs: { role: "radiogroup", "aria-label": `${TAB_NAME[channel]} color` } }, ...CHAT_COLORS.map(swatch)),
    );
  }

  /** What What MesoVibe sees says about the HP and MP numbers: the values read, or why not. */
  function hpMpLine(status: Status): string {
    const r = status.hpMp;
    if (r !== null) return `HP ${r.hp}/${r.maxHp} · MP ${r.mp}/${r.maxMp}`;
    switch (status.hpMpState) {
      case "off":
        return "Not reading: capture is paused.";
      case "learning":
        return "Learning the digits from your EXP gains.";
      case "reading":
        return "Reading";
      case "missing_digits":
        return `Waiting for an EXP gain that shows ${digitsWanted(status.hpMpMissing ?? "")}.`;
      case "covered":
        return "Covered right now. Nothing to do.";
      case "not_found":
        return "Not found next to the EXP bar. Keep the bar at the bottom of the game in view.";
    }
  }

  /** "a 7", "an 8", or "a digit it hasn't seen yet: 0, 4 or 5": the one it waits for is among them. */
  function digitsWanted(digits: string): string {
    const list = [...digits];
    if (list.length === 0) return "the digits it needs";
    if (list.length === 1) return `${list[0] === "8" ? "an" : "a"} ${list[0]}`;
    return `a digit it hasn't seen yet: ${list.slice(0, -1).join(", ")} or ${list.at(-1)}`;
  }

  /** The map's name as MesoVibe last read it, or why it can't. */
  function mapLine(status: Status): Node {
    if (status.map === null) return h("span", {}, "Looking for the minimap.");
    const key = status.map.key;
    if (key === null) return h("span", {}, "Minimap not found. Keep the minimap open and in view.");
    tracker.pictures.want([key]);
    return namePicture({ gameText: key, label: "The map's name, as MesoVibe read it" }, tracker.pictures);
  }

  /** Whether MesoVibe reads your mesos at this game size, and how. */
  function mesosLine(state: NonNullable<Status["mesos"]>): string {
    switch (state) {
      case "learning":
        return "Learning the digits of your meso total. Keep your inventory open a few seconds.";
      case "unsupported":
        return "Can't read your mesos at this game size yet.";
      default:
        return "Read whenever your inventory, an NPC shop or storage is open.";
    }
  }

  /** Whether MesoVibe reads your quick slots at this game size. */
  function slotsLine(state: NonNullable<Status["slots"]>): string {
    switch (state) {
      case "not_found":
        return "Can't see your quick slots. Keep them open and in view to count potions.";
      case "unsupported":
        return "Can't read your quick slots at this game size yet.";
      default:
        return "Read up to 4 times a second: which item each slot holds, and when its count changes.";
    }
  }

  function seesView(): Node[] {
    const status = panel.status;
    const reading = status?.reading === true && !panel.settings.safeMode;
    let box: string;
    if (!reading) box = "Not reading: Safe mode is on.";
    else if (status?.exp) {
      const r = status.exp;
      const level = r.level === null ? "Level ?" : `Level ${r.level}`;
      // Late in a level the HUD shows only the percent, and the EXP is worked out from it.
      const exp = r.exp === null ? "EXP hidden" : `${r.expShown ? "" : "≈"}${formatDigits(r.exp)} EXP`;
      box = `✓ ${level} · ${exp} · ${formatPercent(r.pctHundredths)} · ${r.confirmed ? "sure" : "checking"}`;
    } else if (status?.unreadable === "learning" || status?.unreadable === "not_calibrated") box = "Learning the digits from your EXP gains.";
    else if (status?.unreadable) box = `Can't read (${status.unreadable.replaceAll("_", " ")}).`;
    else box = "Waiting for a picture.";
    const game = status?.game;
    return [
      h(
        "section",
        { class: "block" },
        h("h2", { class: "label" }, "Latest reading"),
        panel.snapshot !== null && reading
          ? h("img", { class: "thumbnail", attrs: { src: panel.snapshot, alt: "The part of the game window MesoVibe read last" } })
          : h("p", { class: "state empty" }, "No picture yet. It appears while MesoVibe is reading the game."),
        h("p", { class: "text muted" }, `The exact rows MesoVibe reads, at the game's own size. This picture stays ${keptHere(panel)}.`),
        h("div", { class: "reading-box" }, h("span", { class: "label" }, "EXP bar"), h("span", { class: "mono" }, box)),
        reading && status
          ? h("div", { class: "reading-box", attrs: { "data-key": "sees-hp-mp" } }, h("span", { class: "label" }, "HP and MP"), h("span", status.hpMp ? { class: "mono" } : {}, hpMpLine(status)))
          : null,
        reading && status ? h("div", { class: "reading-box", attrs: { "data-key": "sees-map" } }, h("span", { class: "label" }, "Map name"), mapLine(status)) : null,
        reading && status?.mesos
          ? h("div", { class: "reading-box", attrs: { "data-key": "sees-mesos" } }, h("span", { class: "label" }, "Mesos"), h("span", {}, mesosLine(status.mesos)))
          : null,
        reading && status?.slots
          ? h("div", { class: "reading-box", attrs: { "data-key": "sees-slots" } }, h("span", { class: "label" }, "Quick slots"), h("span", {}, slotsLine(status.slots)))
          : null,
        reading && status?.tooltips
          ? h(
              "div",
              { class: "reading-box", attrs: { "data-key": "sees-item-names" } },
              h("span", { class: "label" }, "Item names"),
              h(
                "span",
                {},
                status.tooltips === "learning"
                  ? "Learning the game's letters from the items you point at. Only the first time."
                  : "Read when you point at an item while your inventory, equipment window, an NPC shop or storage is open.",
              ),
            )
          : null,
        h(
          "dl",
          { class: "key-value" },
          h("dt", {}, "Game area"),
          h(
            "dd",
            { class: "mono" },
            game ? `${game.width}×${game.height}${game.scale > 1 ? `, Retina ${game.scale}×` : ""}` : "?",
          ),
          h("dt", {}, "How often"),
          h(
            "dd",
            {},
            "Up to 4 times a second, the bottom strip. The whole game picture about once a second for your mesos, and up to 4 times a second while your inventory, an NPC shop or storage is open; and after a map change and every 30 seconds, for the map's name.",
          ),
        ),
      ),
      h(
        "section",
        { class: "block" },
        h("h2", { class: "label" }, "Reads"),
        h("p", {}, "The EXP bar: your level, EXP and percent."),
        h("p", {}, "The HP and MP numbers next to the EXP bar."),
        h("p", {}, "The minimap's map name, as a picture."),
        h("p", {}, "Your mesos, when your inventory, an NPC shop or storage is open: the mesos you carry, never the amount stored."),
        h("p", {}, "Your quick slots: which item each holds and when its count changes, to count the potions you drink."),
        panel.settings.priceLabel
          ? h(
              "p",
              { attrs: { "data-key": "sees-tooltips" } },
              "Item tooltips, while your inventory, equipment window, an NPC shop or storage is open: the name of the item you point at, to show its price.",
            )
          : null,
        h("p", {}, "The chat box: whisper, party and friend lines, as pictures."),
        h("h2", { class: "label" }, "Never reads"),
        h("p", {}, "Your keyboard or mouse · the game's memory · the game's files · network traffic"),
        // Safe mode is turned on only in Settings; here, only the way back.
        panel.settings.safeMode ? button("Start reading", () => void setSafeMode(false), "primary", "sees-start") : null,
      ),
    ];
  }

  /** "Look: Light | Dark": a radio group, so arrow keys move between the two and pick as they go. */
  function lookSettings(): Node {
    const look = shownLook(panel.settings);
    // With no look saved yet (an install updated from before there was a choice), Dark shows as
    // chosen; picking it saves it, and ends the one-time line, like any other pick.
    const pick = (next: Look) => {
      if (next !== panel.settings.look) void setLook(next, "settings");
    };
    const radio = ([value, label]: [Look, string]) => {
      const tag = `look-${value}`;
      return h(
        "button",
        {
          class: "choice",
          attrs: {
            type: "button",
            role: "radio",
            "aria-checked": value === look ? "true" : "false",
            // Tab enters the group on the chosen look; arrows do the rest.
            tabindex: value === look ? "0" : "-1",
            "data-key": tag,
          },
          on: {
            click: () => pick(value),
            keydown: (event) => {
              const key = (event as KeyboardEvent).key;
              if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key)) {
                event.preventDefault();
                pick(value === "light" ? "dark" : "light");
              }
            },
          },
        },
        label,
      );
    };
    return hinted(
      h(
        "div",
        { class: "setting-row" },
        h("span", { attrs: { id: "look-name" } }, "Look"),
        h("div", { class: "two-choice", attrs: { role: "radiogroup", "aria-labelledby": "look-name" } }, ...LOOKS.map(radio)),
      ),
      "Dark is easier on the eyes at night. The price label always matches the game.",
      "settings-look-hint",
    );
  }

  function displaySettings(): Node {
    const s = panel.settings;
    if (!can(panel, "overlays")) {
      // No label over the game in a browser: the same setting turns on the tooltip reader for the
      // Prices tab alone.
      return h(
        "section",
        { class: "block" },
        h("h2", { class: "label" }, "Display"),
        lookSettings(),
        hinted(
          toggle("Show the item I point at in Prices", s.priceLabel, (on) => void setPriceLabel(on), "settings-price-label"),
          "While your inventory, equipment window, an NPC shop or storage is open, the Prices tab shows the item you point at.",
          "settings-price-label-hint",
        ),
      );
    }
    return h(
      "section",
      { class: "block" },
      h("h2", { class: "label" }, "Display"),
      lookSettings(),
      hinted(
        toggle("Keep MesoVibe with the game", s.dock, (on) => void setDisplay({ dock: on }), "settings-dock"),
        "With room beside the game window, this panel sits against it and follows it when it moves.",
        "settings-dock-hint",
      ),
      hinted(
        toggle("Mini-HUD when there's no room", s.miniHud, (on) => void setDisplay({ miniHud: on }), "settings-hud"),
        "A small card in a corner of the game with your EXP/hr, mesos/hr and time to level. Clicks go through it to the game. Off, MesoVibe never draws over the game.",
        "settings-hud-hint",
      ),
      s.dock && s.miniHud
        ? h(
            "div",
            { class: "segmented", attrs: { role: "radiogroup", "aria-label": "Mini-HUD corner" } },
            ...CORNERS.map(([corner, label]) =>
              h(
                "button",
                {
                  class: "segment",
                  attrs: {
                    type: "button",
                    role: "radio",
                    "aria-checked": s.miniHudCorner === corner ? "true" : "false",
                    "data-key": `corner-${corner}`,
                  },
                  on: { click: () => void setDisplay({ corner }) },
                },
                label,
              ),
            ),
          )
        : null,
      hinted(
        toggle("Prices next to item tooltips", s.priceLabel, (on) => void setPriceLabel(on), "settings-price-label"),
        "While your inventory, equipment window, an NPC shop or storage is open, the item you point at shows its Free Market price under its tooltip. Clicks go through it to the game.",
        "settings-price-label-hint",
      ),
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
        `${startupNote(os)} Off, closing the panel quits MesoVibe.`,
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

  /** Settings > About's update line, in words for each state (app/src/updater.rs). */
  function updateWords(update: UpdateStatus): Node {
    const checked = update.checkedAtMs === null ? "" : ` Last checked at ${clockTime(update.checkedAtMs)}.`;
    switch (update.state) {
      case "idle":
        return document.createTextNode("MesoVibe looks for updates shortly after it starts.");
      case "checking":
        return document.createTextNode("Checking for updates…");
      case "upToDate":
        return document.createTextNode(`MesoVibe is up to date.${checked}`);
      case "downloading":
        return document.createTextNode(`Downloading MesoVibe ${update.version ?? ""}…`);
      case "ready":
        return document.createTextNode(`MesoVibe ${update.version ?? ""} is ready to install.`);
      case "installing":
        return document.createTextNode(`Restarting into MesoVibe ${update.version ?? ""}…`);
      case "failed":
        return h("span", {}, h("span", { class: "error-subject" }, "Update check failed. "), update.error ?? "", checked);
      case "off":
        return document.createTextNode("Updates are off in development builds.");
    }
  }

  function updateSettings(): Node {
    const update = panel.update;
    const busy = update === null || ["checking", "downloading", "installing", "off"].includes(update.state);
    const check = button(
      "Check now",
      () => {
        if (panel.update !== null) panel.update = { ...panel.update, state: "checking" };
        paintView();
        void host.checkForUpdates();
      },
      "secondary",
      "settings-update-check",
    );
    check.disabled = busy;
    return hinted(
      h(
        "div",
        { class: "update-settings" },
        h("p", { class: "text", attrs: { "data-key": "settings-update-status" } }, update === null ? "…" : updateWords(update)),
        h("div", { class: "actions" }, check, update?.state === "ready" ? restartButton("settings-update-restart") : null),
      ),
      UPDATE_CHECK_NOTE,
      "settings-update-note",
    );
  }

  function settingsView(): (Node | null)[] {
    const info = panel.info;
    const reading = [
      can(panel, "safeMode")
        ? hinted(
            toggle("Safe mode", panel.settings.safeMode, (on) => void setSafeMode(on), "settings-safe"),
            "Safe mode turns capture off. MesoVibe then reads nothing at all.",
            "settings-safe-hint",
          )
        : null,
      can(panel, "startup") ? startupSettings() : null,
    ];
    return [
      reading.some((part) => part !== null) ? h("section", { class: "block" }, h("h2", { class: "label" }, "Reading"), ...reading) : null,
      h(
        "section",
        { class: "block" },
        h("h2", { class: "label" }, "Sessions"),
        hinted(
          toggle(
            "Pause and end sessions on their own",
            panel.summary?.autoPause ?? true,
            (on) => tracker.action(on ? "auto-on" : "auto-off"),
            "settings-auto",
            panel.summary === null,
          ),
          "With no EXP for a minute, the session pauses from your last kill, and your next kill resumes it. Leave the map and gain no EXP for a minute, and it ends from when you left.",
          "settings-auto-hint",
        ),
      ),
      displaySettings(),
      h(
        "section",
        { class: "block" },
        h("h2", { class: "label" }, "Prices"),
        hinted(
          h(
            "div",
            { class: "segmented", attrs: { role: "radiogroup", "aria-label": "Prices for world" } },
            ...WORLDS.map(([world, label]) =>
              h(
                "button",
                {
                  class: "segment",
                  attrs: {
                    type: "button",
                    role: "radio",
                    "aria-checked": panel.settings.priceWorld === world ? "true" : "false",
                    "data-key": `settings-price-world-${world}`,
                  },
                  on: { click: () => void setPriceWorld(world) },
                },
                label,
              ),
            ),
          ),
          "Each world has its own Free Market. The Prices tab shows the prices of the world you choose here or in the tab.",
          "settings-price-world-hint",
        ),
      ),
      h(
        "section",
        { class: "block" },
        h("h2", { class: "label" }, "Privacy"),
        h("p", {}, `Everything MesoVibe keeps stays ${keptHere(panel)}.`),
        h(
          "button",
          {
            class: "danger-link",
            attrs: { type: "button", "data-key": "settings-delete" },
            on: {
              click: () =>
                confirmDialog(
                  {
                    title: "Delete all session history?",
                    deletes: [`Every past session ${keptHere(panel)}: EXP gained, time played, rates, mesos and items, and the All time totals.`],
                    keeps: ["The session running now, your settings, item names and NPC prices, map name pictures, and everything outside the Session Tracker."],
                    confirmLabel: "Delete session history",
                  },
                  () => tracker.action("delete-history"),
                ),
            },
          },
          "Delete all session history…",
        ),
      ),
      h(
        "section",
        { class: "block" },
        h("h2", { class: "label" }, "About"),
        h(
          "dl",
          { class: "key-value" },
          h("dt", {}, "Version"),
          h("dd", { class: "mono" }, info?.version ?? "?"),
          h("dt", {}, "Event schema"),
          h("dd", { class: "mono" }, info ? String(info.eventSchema) : "?"),
        ),
        can(panel, "updates") ? updateSettings() : null,
        h("p", { class: "text muted", attrs: { "data-key": "settings-price-note" } }, PRICE_DOWNLOAD_NOTE),
        h("p", { class: "text muted" }, "Open source (BSD-2-Clause): github.com/danielfang7/MesoVibe"),
        h(
          "p",
          { class: "text muted" },
          "Fonts: Atkinson Hyperlegible Next and Mono, Manrope, DM Mono, and Nunito, under the SIL Open Font License 1.1.",
        ),
        h(
          "p",
          { class: "text muted" },
          "Item and map data: OSMS Data Explorer (osmsdataexplorer.com) under CC BY 4.0 (creativecommons.org/licenses/by/4.0), trimmed to item names, tabs, NPC prices and flags, map names and regions, and what Meat and Lemon restore.",
        ),
        h(
          "p",
          { class: "text muted", attrs: { "data-key": "settings-price-credit" } },
          "Free Market prices: Cozy Markets (cozy.markets), which isn't part of MesoVibe and doesn't endorse it. Prices are estimates.",
        ),
        h("p", { class: "text muted" }, "Not affiliated with or endorsed by Nexon. MapleStory is a trademark of Nexon."),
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
    if (status.state !== "blocked") panel.helpOpen = false;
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
        paintChat();
      }
      // Of the other views, only What MesoVibe sees shows the status. Settings isn't rebuilt
      // under the pointer four times a second, which would drop the hint it's showing.
    } else if (panel.view === "sees") paintView();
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
    if (panel.view === "chat") paintChat();
  });
  void host.onGameEvent((event, atMs) => {
    if (event.type === "ExpChanged") trackerHasBar = true;
    if (event.type === "MapChanged") trackerHasMap = true;
    tracker.event(event, atMs);
  });
  void host.onSnapshot((png) => {
    panel.snapshot = png;
    if (panel.view === "sees") paintView();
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
    if (panel.view === "settings") paintView();
  });
  void host.startup().then((startup) => {
    panel.startup = startup;
    if (panel.view === "settings") paintView();
  });
  const setUpdate = (update: UpdateStatus) => {
    panel.update = update;
    paintStrip();
    if (panel.view === "settings") paintView();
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
