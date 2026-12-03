/**
 * MesoVibe plugin SDK.
 *
 * Plugins run in a Web Worker with no DOM, no Tauri IPC and no network. They get
 * typed events from the engine, describe their panels with host-rendered components, and pick
 * semantic variants, never colors. Event types are generated from the engine's Rust schema,
 * in ./generated.
 *
 * A plugin is one module that calls {@link definePlugin}. The host and the plugin talk only
 * through the messages in {@link ToPlugin} and {@link ToHost}, so the same plugin runs unchanged
 * if plugins later run isolated in a Web Worker.
 */

import type { Event, HpMpState } from "./generated/events.js";

export type { Event, HpMpState, NoticeState } from "./generated/events.js";
export { SCHEMA_VERSION } from "./generated/events.js";
export { formatCompact, formatDigits, formatDuration, formatExpRate, formatMinutes, formatPercent } from "./format.js";

/** Semantic variants; the host maps them to its color tokens and owns contrast. */
export type Variant = "default" | "accent" | "warn" | "danger" | "muted";

/** What a plugin declares about itself. */
export interface PluginManifest {
  /** Stable id, kebab-case, matching the plugin's folder name. */
  id: string;
  /** Name shown in the rail tooltip and settings. */
  name: string;
}

/** Where capture is, as the host reports it. Events arrive only while `capturing`. */
export type CaptureState = "off" | "no_game" | "capturing" | "paused" | "blocked";

// MARK: components. The host renders them as text, never HTML.

/**
 * A name shown as a picture of the game's own lettering: an item's or map's `item_key` or
 * `map_key` from an event. The host draws the picture it keeps for that key, in the text's color.
 * `label` is what screen readers hear; `suffix` is muted text after the picture, like "+2 maps".
 *
 * @experimental May change before the Loot Tracker's first release.
 * @example
 * { kind: "keyValue", items: [["Map", { gameText: event.map_key, label: "Map first played Nov 10, 9:42 PM" }]] }
 */
export interface GameTextCell {
  gameText: string;
  label?: string;
  suffix?: string;
}

/** What a table cell or key-value value holds: text, nothing yet ("?"), or a name picture. */
export type Cell = string | null | GameTextCell;

/**
 * One number with its label, like "EXP/hr 1.84M". `value` null shows "?" (never 0). On its own it's
 * a section's headline figure, drawn large with its label after it; in a `statRow`, a smaller one
 * under its label.
 */
export interface StatNode {
  kind: "stat";
  label: string;
  value: string | null;
  /** A smaller line under the value, like a full-digit count. */
  detail?: string;
  variant?: Variant;
}

/** Asks the player before an irreversible action: what goes, what stays. */
export interface Confirm {
  title: string;
  deletes: string[];
  keeps: string[];
  /** The confirm button's label, naming the action ("Delete session history"), never "OK". */
  confirmLabel: string;
}

/**
 * An icon button at the right end of a table row, like Past sessions' delete. Its label names the
 * row ("Delete the session from Nov 10, 5:15 PM"): screen readers read it and the pointer shows it.
 */
export interface RowAction {
  icon: "delete";
  label: string;
  /** Sent back to the plugin as an action when pressed. */
  action: string;
}

/**
 * An icon before a section's title, as the panel's own sections have: a clock turning back, coins,
 * or a potion flask.
 */
export type SectionIcon = "history" | "loot" | "potion";

/**
 * A section: its title over its children. With `fold`, its title is a divider heading with a Hide
 * details / Show details button, open or closed at first ("closed" for something the player looks
 * at now and then, like Past sessions); the panel keeps the player's choice after that, by title.
 * Folding only hides: the plugin carries on as before.
 */
export interface SectionNode {
  kind: "section";
  title: string;
  children: ViewNode[];
  icon?: SectionIcon;
  fold?: "open" | "closed";
}

export type ViewNode =
  | SectionNode
  | { kind: "row"; children: ViewNode[] }
  | { kind: "divider" }
  | StatNode
  | { kind: "statRow"; stats: StatNode[] }
  | { kind: "progress"; label: string; fraction: number | null; text: string }
  | {
      kind: "table";
      columns: string[];
      rows: Cell[][];
      numeric?: boolean[];
      /**
       * Smaller, muted lines under each row's first cell, by row: one line, several, or null for
       * none.
       */
      details?: (string | string[] | null)[];
      /** An icon button at the end of each row, by row, or null for none. */
      rowActions?: (RowAction | null)[];
    }
  | { kind: "keyValue"; items: [string, Cell][] }
  | { kind: "text"; text: string; variant?: Variant }
  | {
      kind: "button";
      label: string;
      /** Sent back to the plugin as an action when pressed. */
      action: string;
      style?: "primary" | "secondary" | "danger-link";
      confirm?: Confirm;
      /**
       * What screen readers hear when the label alone doesn't say what the button acts on: a
       * "Count it" under a line about a held rise is "Count the 5M rise in Profit".
       */
      spoken?: string;
    }
  | { kind: "loading"; text: string }
  | { kind: "empty"; text: string }
  | { kind: "error"; text: string }
  | { kind: "partial"; text: string };

/** What the Session Tracker shows in the always-visible session strip. */
export interface SessionSummary {
  /** Session EXP per hour; null until the first gain. */
  expPerHour: number | null;
  /** The last 5 minutes' rate; null until the first gain. */
  recentExpPerHour: number | null;
  expGained: number;
  level: number | null;
  /** Percent through the level, in hundredths (6420 = 64.20%). */
  pctHundredths: number | null;
  /** Minutes to the next level at the session rate, the same rate as `expPerHour`; null when unknown. */
  minutesToLevel: number | null;
  /** EXP left to the next level; null when the level's size isn't known. */
  expToGo: number | null;
  /**
   * `expToGo` was worked out from the percent, which the HUD shows alone late in a level, so it
   * can be off by up to a hundredth of a percent's worth: show it as approximate.
   */
  expToGoApprox: boolean;
  /** Time played while capturing, in milliseconds. */
  activeMs: number;
  /**
   * The Session view's Loot headline: mesos picked up per hour, over the play time between two
   * meso totals read in the inventory or a shop. Null until two totals a minute of play apart
   * were read.
   *
   * @experimental May change before the meso total is read.
   */
  lootPerHour: number | null;
  /** The session has EXP, or loot without EXP, worth keeping: End is offered. */
  canEnd: boolean;
  /** The session has something to throw away: Reset is offered. */
  canReset: boolean;
  /** The session counted loot but no EXP yet: the strip says "Pickups only so far". */
  lootOnly: boolean;
  /** The session is paused: no time, EXP or loot counts until Resume. */
  paused: boolean;
  /**
   * The session paused on its own, after a minute with no EXP on its map, and its next gain resumes
   * it. False for a pause the player pressed.
   */
  autoPaused: boolean;
  /**
   * The player's setting: a session pauses on its own after a minute with no EXP, and ends a minute
   * after they leave its map with no EXP. On unless turned off.
   */
  autoPause: boolean;
  /** Pause is offered (Resume, while paused): the session has started. */
  canPause: boolean;
  /**
   * The session just ended counts what's sold at a shop until then (epoch milliseconds): the
   * strip asks the player to sell their loot by that time. Null when nothing waits.
   *
   * @experimental May change before the meso total is read.
   */
  closeOutBy: number | null;
  /**
   * MesoVibe can read the meso total, and the session has none read yet or only one older than
   * 15 minutes: the mini-HUD asks for the inventory.
   *
   * @experimental May change before the meso total is read.
   */
  askForMesos: boolean;
  /**
   * A meso total was read for this session (since any change of character), so asking for the
   * inventory again is a reminder for a new mesos/hr, not the start of counting: the mini-HUD
   * words its ask by it.
   *
   * @experimental May change before the meso total is read.
   */
  mesosRead?: boolean;
  /**
   * Mesos spent on potions per hour, while potions are counted and some were; null before a
   * minute of counting, with none counted, or where they can't be.
   *
   * @experimental May change as more potions are counted.
   */
  potCostPerHour?: number | null;
  /**
   * Potions can be counted but none has been this session: the mini-HUD asks for the pet's
   * potions in a quick slot, where their count can be read.
   *
   * @experimental May change as more potions are counted.
   */
  potsUncounted?: boolean;
  /** Level-ups counted this session. */
  levelUps?: number;
  /** EXP lost this session (a death), never taken from EXP gained. */
  expLost?: number;
  /**
   * The session's mesos in and out, for the Session overview's bookkeeping; null before the
   * session's first gain, and from a host that reads no meso total while none was read.
   *
   * @experimental May change as more of the session's mesos are counted.
   */
  books?: SessionBooks | null;
}

/**
 * A session's mesos as a sum that reads top to bottom: mesos picked up, plus loot sold and any big
 * jumps the player counted, less what potions cost, gives the net. Each figure is null while it
 * isn't known, never 0 in its place.
 *
 * @experimental May change as more of the session's mesos are counted.
 */
export interface SessionBooks {
  /** Mesos picked up, once two meso totals were read; null before. A picked-up 0 is a real 0. */
  pickedUp: number | null;
  /** What shops paid for loot; null before a sale. */
  sold: number | null;
  /** Rises held out as too big for farming that the player counted in; 0 for none. */
  counted: number;
  /**
   * What the potions used cost, while potions are counted; null where they aren't, or before any
   * time was counted.
   */
  potions: number | null;
  /** `potions` is a lower bound: some uses were only maybe potions. */
  potionsAtLeast: boolean;
  /**
   * Potions weren't counted for part of the session (the HP and MP numbers, or the quick slots they
   * count from, couldn't be read), so `potions` is a lower bound for the session and `net` an upper
   * one. `potionsPerHour` is unaffected: it's over the time they were counted.
   */
  potionsPartial?: boolean;
  /**
   * What potions cost per hour of counting, 0 with none used; null where they aren't counted, or
   * before a minute of counting.
   */
  potionsPerHour: number | null;
  /** Picked up, sold and counted, less `potions` when known; null before any mesos were read. */
  net: number | null;
  /** `net` has the potions taken out; false when their cost isn't known. */
  netAfterPotions: boolean;
  /**
   * The last meso total is over 15 minutes old, or another character's first is awaited: mesos/hr
   * is shown muted, never as current.
   */
  mesosStale: boolean;
  /**
   * MesoVibe reads the meso total, the session is running, and none was read for two minutes (or
   * another character's first is awaited): the bookkeeping asks the player to open their inventory
   * so Mesos picked up catches up.
   */
  mesosDue?: boolean;
}

/**
 * The HP and MP numbers next to the EXP bar, as the engine read them: sent when any changed, and
 * with `continuous` false when something may have happened unseen since the last reading (see
 * {@link Event}). A plugin that starts mid-session didn't see the reading before its first one, so
 * it takes that first one as its starting point whatever `continuous` says. MesoVibe only reads
 * these numbers from the screen: a plugin can't drink a potion or send any input to the game (see
 * Fair play in README.md).
 *
 * @experimental May change when potions are counted from the quick slots.
 * @example
 * onEvent(event) {
 *   if (event.type === "HpMpChanged") {
 *     context.render([{ kind: "stat", label: "HP", value: `${event.hp}/${event.max_hp}` }]);
 *   }
 * }
 */
export type HpMpChanged = Extract<Event, { type: "HpMpChanged" }>;

/**
 * How the engine is reading the HP and MP numbers, the meso total and the quick slots. While
 * `hpMp` is `missing_digits`, `hpMpMissing` lists the digits the EXP field hasn't shown yet, such
 * as "7" or "045": the one the HP and MP numbers wait for is among them. It is null otherwise.
 * `mesos` says how the meso total in the inventory and shop windows is read, and `slots` how the
 * quick slots are; each is absent from a host that doesn't read it.
 *
 * @experimental May change before the meso total is read.
 */
export interface Readers {
  hpMp: HpMpState;
  hpMpMissing: string | null;
  mesos?: MesoState;
  slots?: QuickSlotState;
  expBar?: ExpBarState;
}

/**
 * Whether something is over the EXP bar's numbers on the engine's last tick: `covered` (the HUD is
 * there but its text can't be read, as with a cursor over it, so a gain can't be seen) or `clear`
 * (read, or no HUD to read at all: a map fading, character select, the Cash Shop). Absent from
 * hosts that don't say.
 */
export type ExpBarState = "clear" | "covered";

/**
 * How the meso total is read: `reading` (it's read whenever the inventory or a shop is open long
 * enough), `learning` (its digits are still being learned; keep the inventory open a few seconds),
 * or `unsupported` (it can't be read at this game size).
 *
 * @experimental May change before the meso total is read.
 */
export type MesoState = "reading" | "learning" | "unsupported";

/**
 * How the quick slots are read: `reading` (every frame), `not_found` (the panel isn't where the
 * HUD puts it: hidden, covered, or another screen), or `unsupported` (it can't be read at this
 * game size).
 *
 * @experimental May change while the quick slots are new.
 */
export type QuickSlotState = "reading" | "not_found" | "unsupported";

/**
 * A page a plugin draws besides its main view, in a rail tab of its own. First-party Session
 * Tracker only, for now: `loot` is the Loot tab.
 *
 * @experimental May change before the Loot Tracker's first release.
 */
export type PluginPage = "loot";

// MARK: the protocol between host and plugin

/** Host to plugin. */
export type ToPlugin =
  | { type: "start"; saved: unknown; atMs: number; capture: CaptureState; readers: Readers }
  | { type: "event"; event: Event; atMs: number }
  | { type: "capture"; state: CaptureState; atMs: number }
  | { type: "readers"; readers: Readers; atMs: number }
  | { type: "action"; action: string; atMs: number }
  | { type: "tick"; atMs: number };

/** Plugin to host. */
export type ToHost =
  | { type: "ready"; manifest: PluginManifest }
  | { type: "render"; view: ViewNode[]; page?: PluginPage }
  | { type: "summary"; summary: SessionSummary | null }
  | { type: "save"; data: unknown }
  | { type: "notice"; text: string; undo?: string };

/** What a running plugin can do. */
export interface PluginContext {
  /** What this plugin saved last time, or null. */
  readonly saved: unknown;
  /** Replaces the plugin's view, or with `page`, that page's ({@link PluginPage}). */
  render(view: ViewNode[], page?: PluginPage): void;
  /** Keeps data on this computer, replacing what was kept before. */
  save(data: unknown): void;
  /** Feeds the session strip. First-party Session Tracker only, for now. */
  setSummary(summary: SessionSummary | null): void;
  /** A short message in the strip, with an optional Undo that sends `undo` back as an action. */
  notice(text: string, undo?: string): void;
}

/** What a plugin reacts to. Times are the host's clock, in milliseconds since the epoch. */
export interface Handlers {
  onEvent?(event: Event, atMs: number): void;
  onCapture?(state: CaptureState, atMs: number): void;
  /** How the HP and MP numbers or the meso total are read changed. @experimental */
  onReaders?(readers: Readers, atMs: number): void;
  onAction?(action: string, atMs: number): void;
  /** Once a second, for clocks and rates. */
  onTick?(atMs: number): void;
}

export interface Plugin {
  manifest: PluginManifest;
  start(context: PluginContext, atMs: number, capture: CaptureState, readers: Readers): Handlers;
}

/** The parts of a Worker's global scope the SDK uses. */
interface WorkerScope {
  postMessage(message: ToHost): void;
  onmessage: ((message: { data: ToPlugin }) => void) | null;
}

/**
 * Runs `plugin` in this Worker: answers the host's messages and sends the plugin's.
 * Call it once, at the top level of the plugin's module.
 */
export function definePlugin(plugin: Plugin): void {
  const scope = globalThis as unknown as WorkerScope;
  const send = (message: ToHost) => scope.postMessage(message);
  let handlers: Handlers | null = null;
  scope.onmessage = ({ data }) => {
    if (data.type === "start") {
      const context: PluginContext = {
        saved: data.saved ?? null,
        render: (view, page) => send(page === undefined ? { type: "render", view } : { type: "render", view, page }),
        save: (saved) => send({ type: "save", data: saved }),
        setSummary: (summary) => send({ type: "summary", summary }),
        notice: (text, undo) => send(undo === undefined ? { type: "notice", text } : { type: "notice", text, undo }),
      };
      handlers = plugin.start(context, data.atMs, data.capture, data.readers);
      return;
    }
    if (handlers === null) return;
    switch (data.type) {
      case "event":
        handlers.onEvent?.(data.event, data.atMs);
        break;
      case "capture":
        handlers.onCapture?.(data.state, data.atMs);
        break;
      case "readers":
        handlers.onReaders?.(data.readers, data.atMs);
        break;
      case "action":
        handlers.onAction?.(data.action, data.atMs);
        break;
      case "tick":
        handlers.onTick?.(data.atMs);
        break;
    }
  };
  send({ type: "ready", manifest: plugin.manifest });
}
