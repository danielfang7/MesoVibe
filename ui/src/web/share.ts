// The browser version's share of the game window: asking the browser for it, refusing a screen or a
// tab, noticing when it ends, and what the panel's status strip says at each step, with the button
// that comes next. The share is the only way MesoVibe sees the game in a browser, and the player
// starts and stops it from the browser's own controls (see Fair play in README.md).

import type { ShareHelp, State } from "../ipc.js";

/** How long a share may show no status bar before the strip says what to do: the login and
 * character screens have none, so a short wait is normal. */
export const WAIT_MS = 10_000;

export type ShareState =
  /** No window sharing here: a phone, a tablet or an old browser. */
  | { kind: "unsupported" }
  /** Not sharing; `cancelled` when the player closed the browser's list without picking. */
  | { kind: "idle"; cancelled: boolean }
  /** The browser's list of windows is open. */
  | { kind: "asking" }
  /** Sharing since `since`; `seen` is when the game was last found in it. */
  | { kind: "sharing"; since: number; seen: number | null }
  /** The share stopped: the game closed, or Stop in the browser's bar. */
  | { kind: "ended" }
  /** The player shared a screen or a browser tab. */
  | { kind: "wrongSurface" }
  /** A Mac didn't let the browser record the screen. */
  | { kind: "denied" }
  | { kind: "failed"; message: string }
  /** Reading stopped after engine errors, until Retry. */
  | { kind: "stopped"; message: string };

/** Where the page runs, for steps that differ on a Mac. */
export interface Place {
  mac: boolean;
  /** The browser's name as macOS lists it in Screen Recording, or "your browser". */
  browser: string;
}

export interface ShareOptions {
  place: Place;
  /** The browser can share a window at all. */
  supported: boolean;
  /** The browser keeps what MesoVibe saves; some private windows don't. */
  kept: boolean;
  /** Opens the browser's list of windows. */
  ask(): Promise<MediaStream>;
  now(): number;
  /** A share began: its frames go to the engine. */
  shared(stream: MediaStream): void;
  /** The share ended. */
  ended(): void;
  /** Retry after reading stopped. */
  retry(): void;
}

/** The share options the browser's list takes: one window at its own size, not a screen or this tab. */
export const DISPLAY_MEDIA = {
  video: {
    displaySurface: "window",
    // A picture scaled down to fit a limit is at no scale locating knows, and wouldn't hold the
    // pixels the readers need.
    width: { max: 8192 },
    height: { max: 8192 },
    resizeMode: "none",
    frameRate: { ideal: 8, max: 15 },
  },
  audio: false,
  monitorTypeSurfaces: "exclude",
  selfBrowserSurface: "exclude",
  surfaceSwitching: "exclude",
} as DisplayMediaStreamOptions;

/** The browser and computer, from the user agent: only the Mac's steps and the browser's name depend on it. */
export function placeOf(userAgent: string): Place {
  const mac = /Macintosh|Mac OS X/.test(userAgent) && !/iPhone|iPad/.test(userAgent);
  const browser = /Edg\//.test(userAgent)
    ? "Microsoft Edge"
    : /Firefox\//.test(userAgent)
      ? "Firefox"
      : /Chrome\//.test(userAgent)
        ? "Google Chrome"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : "your browser";
  return { mac, browser };
}

export class Sharing {
  private current: ShareState;
  private stream: MediaStream | null = null;
  /** The strip last said the share shows no status bar. */
  private waiting = false;
  private readonly listeners: ((help: ShareHelp | null) => void)[] = [];
  private readonly options: ShareOptions;
  private readonly onTrackEnded = () => this.ended();

  constructor(options: ShareOptions) {
    this.options = options;
    this.current = options.supported ? { kind: "idle", cancelled: false } : { kind: "unsupported" };
  }

  get state(): ShareState {
    return this.current;
  }

  /** Hears the strip's words whenever they change; the first call says them at once. */
  onHelp(handler: (help: ShareHelp | null) => void): void {
    this.listeners.push(handler);
    handler(this.help());
  }

  /** Opens the browser's list. A share already running keeps going until another window is picked. */
  async start(): Promise<void> {
    if (this.current.kind === "unsupported" || this.current.kind === "asking") return;
    const before = this.current;
    this.set({ kind: "asking" });
    let stream: MediaStream;
    try {
      stream = await this.options.ask();
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      const message = error instanceof Error ? error.message : String(error);
      // Chrome says "by system" when macOS refuses it the screen; a plain refusal is the player
      // closing the list, which is no error.
      if (name === "NotAllowedError" && /by system/i.test(message) && this.options.place.mac) this.set({ kind: "denied" });
      else if (name === "NotAllowedError" || name === "AbortError") {
        this.set(before.kind === "sharing" ? before : { kind: "idle", cancelled: true });
      } else this.set({ kind: "failed", message });
      return;
    }
    const track = stream.getVideoTracks()[0];
    const surface = (track?.getSettings() as { displaySurface?: string } | undefined)?.displaySurface;
    if (track === undefined || (surface !== undefined && surface !== "window")) {
      for (const each of stream.getTracks()) each.stop();
      this.set(track === undefined ? { kind: "failed", message: "The share has no picture." } : { kind: "wrongSurface" });
      return;
    }
    this.drop();
    this.stream = stream;
    track.addEventListener("ended", this.onTrackEnded);
    this.options.shared(stream);
    this.set({ kind: "sharing", since: this.options.now(), seen: null });
  }

  /** The share's frames stopped: the player stopped sharing, or the game closed. */
  ended(): void {
    if (this.stream === null) return;
    this.drop();
    this.options.ended();
    this.set({ kind: "ended" });
  }

  /** The engine's state on each tick: whether the game was found in the share. */
  status(state: State): void {
    const now = this.options.now();
    const current = this.current;
    if (current.kind !== "sharing") return;
    if (state === "capturing" || state === "paused") this.current = { ...current, seen: now };
    // Only the change to waiting, and back, changes the strip.
    if (this.waited(this.current as typeof current, now) !== this.waiting) this.tell();
  }

  /** Reading stopped after engine errors, until the player presses Retry. */
  stopped(message: string): void {
    this.set({ kind: "stopped", message });
  }

  /** What the strip says, or null while the share goes as it should. */
  help(): ShareHelp | null {
    const help = this.sharingHelp();
    if (this.options.kept) return help;
    // Reading works without storage; the player should know their sessions end with the tab.
    const note = "This browser won't keep your sessions after you close the tab.";
    return help === null ? { text: null, tone: "idle", body: [note], actions: [] } : { ...help, body: [...help.body, note] };
  }

  private sharingHelp(): ShareHelp | null {
    const state = this.current;
    const { mac, browser } = this.options.place;
    const share = (label = "Share game window", key = "share-start") => ({
      label,
      key,
      primary: true,
      act: () => void this.start(),
    });
    const screenRecording = `In System Settings > Privacy & Security > Screen Recording, turn on ${browser}, then reopen it.`;
    switch (state.kind) {
      case "unsupported":
        return { text: "Can't run here", title: "Open this on a computer", tone: "warn", body: ["In Chrome, Edge, Firefox or Safari."], actions: [] };
      case "idle":
        return {
          text: "Not sharing",
          title: "Pick your MapleStory window",
          tone: "idle",
          body: ["What MesoVibe reads stays in this browser.", ...(mac && state.cancelled ? [`No windows in the list? ${screenRecording}`] : [])],
          actions: [share()],
        };
      case "asking":
        return { text: "Pick a window…", title: "Pick MapleStory Classic", tone: "idle", body: ["It's in your browser's list."], actions: [] };
      case "sharing":
        if (!this.waited(state, this.options.now())) return null;
        return {
          text: "Looking for the game…",
          title: "Log in and enter the game",
          tone: "idle",
          body: ["Wrong window? Share another."],
          actions: [{ ...share("Share another window", "share-other"), primary: false }],
        };
      case "ended":
        return { text: "Sharing stopped", tone: "idle", body: ["Your session is saved."], actions: [share("Share again")] };
      case "wrongSurface":
        return { text: "Wrong window", title: "Share the game window itself", tone: "warn", body: ["Not the whole screen or a tab."], actions: [share()] };
      case "denied":
        return { text: "Can't see your screen", title: "Allow screen recording", tone: "danger", body: [screenRecording], actions: [share("Try again", "share-retry")] };
      case "failed":
        return {
          text: "Couldn't share the window",
          tone: "danger",
          body: [state.message, ...(mac ? [`No windows in the list? ${screenRecording}`] : [])],
          actions: [share("Try again", "share-retry")],
        };
      case "stopped":
        return {
          text: "Reading stopped",
          tone: "danger",
          body: [state.message],
          actions: [
            {
              label: "Retry",
              key: "share-engine-retry",
              primary: true,
              act: () => {
                this.set(this.stream === null ? { kind: "idle", cancelled: false } : { kind: "sharing", since: this.options.now(), seen: null });
                this.options.retry();
              },
            },
          ],
        };
    }
  }

  /** The share has shown no status bar for [`WAIT_MS`]. */
  private waited(state: { since: number; seen: number | null }, now: number): boolean {
    return now - (state.seen ?? state.since) >= WAIT_MS;
  }

  private drop() {
    if (this.stream === null) return;
    for (const track of this.stream.getTracks()) {
      track.removeEventListener("ended", this.onTrackEnded);
      track.stop();
    }
    this.stream = null;
  }

  private set(state: ShareState) {
    this.current = state;
    this.tell();
  }

  private tell() {
    const current = this.current;
    this.waiting = current.kind === "sharing" && this.waited(current, this.options.now());
    const help = this.help();
    for (const listener of this.listeners) listener(help);
  }
}
