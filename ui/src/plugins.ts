// The plugin host: each first-party plugin runs in its own Web Worker with no DOM, no IPC
// and no network, and talks to the panel only through the SDK's messages. The host draws the
// plugin's components as text, and saves the plugin's data through the host's store.
import type {
  CaptureState,
  Cell,
  Event as GameEvent,
  PluginManifest,
  PluginPage,
  Readers,
  RowAction,
  SectionIcon,
  SectionNode,
  SessionSummary,
  ToHost,
  ToPlugin,
  ViewNode,
} from "@mesovibe/sdk";
import type { Confirm } from "@mesovibe/sdk";

import { h, icon } from "./dom.js";
import type { GamePicture, Host } from "./ipc.js";
import { readersChanged } from "./readers.js";

/**
 * A name picture's scale, in the surrounding text's em per game pixel. The minimap's capitals are
 * 9 game pixels tall, so at this scale they stand as tall as the text's capitals beside them.
 */
const NAME_EM_PER_PIXEL = 0.08;
/** Where the minimap lettering's baseline is, in game pixels from the picture's top. */
const NAME_BASELINE = 10;
/** How long a name with no picture kept waits before it's asked for again. */
const ASK_AGAIN_MS = 5_000;

/**
 * Name pictures by key, asked of the host as views need them. `undefined` while asking, `null`
 * when the host kept none.
 */
export class NamePictures {
  private readonly kept = new Map<string, { picture: GamePicture | null; askedAt: number }>();
  private readonly asking = new Set<string>();

  constructor(
    private readonly host: Pick<Host, "gameText">,
    private readonly arrived: () => void,
  ) {}

  get(key: string): GamePicture | null | undefined {
    return this.kept.get(key)?.picture;
  }

  /** Asks for the pictures of `keys` not kept yet, and again for those the host had none for. */
  want(keys: Iterable<string>): void {
    const now = Date.now();
    const missing = [...new Set(keys)].filter((key) => {
      if (this.asking.has(key)) return false;
      const kept = this.kept.get(key);
      return kept === undefined || (kept.picture === null && now - kept.askedAt > ASK_AGAIN_MS);
    });
    if (missing.length === 0) return;
    for (const key of missing) this.asking.add(key);
    void this.host
      .gameText(missing)
      .catch(() => ({}) as Record<string, GamePicture>)
      .then((found) => {
        for (const key of missing) {
          this.asking.delete(key);
          this.kept.set(key, { picture: found[key] ?? null, askedAt: Date.now() });
        }
        this.arrived();
      });
  }
}

/** The name-picture keys a view shows. */
export function gameTextKeys(nodes: ViewNode[]): string[] {
  const keys: string[] = [];
  const cell = (c: Cell) => {
    if (c !== null && typeof c === "object") keys.push(c.gameText);
  };
  for (const node of nodes) {
    if (node.kind === "section" || node.kind === "row") keys.push(...gameTextKeys(node.children));
    else if (node.kind === "table") node.rows.forEach((row) => row.forEach(cell));
    else if (node.kind === "keyValue") node.items.forEach(([, v]) => cell(v));
  }
  return keys;
}

export interface PluginListener {
  /** A view changed: the main view (`undefined`), one page, or `null` for all (pictures arrived). */
  render(page: PluginPage | undefined | null): void;
  summary(summary: SessionSummary | null): void;
  notice(text: string, undo?: string): void;
  crashed(message: string): void;
}

export class PluginHost {
  private worker: Worker | null = null;
  /**
   * Messages sent while the plugin starts, before its worker is there. The game's EXP bar is
   * reported only when it changes, so a reading dropped here wouldn't come again until the next
   * gain.
   */
  private waiting: ToPlugin[] | null = null;
  private ticker: number | undefined;
  manifest: PluginManifest | null = null;
  view: ViewNode[] = [];
  /** The plugin's other pages, as it last drew them. */
  readonly pages: Partial<Record<PluginPage, ViewNode[]>> = {};
  private readers: Readers = { hpMp: "off", hpMpMissing: null };
  /** The pictures the plugin's views name, kept for drawing them. */
  readonly pictures: NamePictures;

  constructor(
    readonly id: string,
    /** The plugin's name for messages shown before it has started and said its own. */
    private readonly name: string,
    private readonly host: Host,
    private readonly listener: PluginListener,
    private capture: CaptureState,
  ) {
    this.pictures = new NamePictures(host, () => this.listener.render(null));
  }

  async start(): Promise<void> {
    this.stop();
    const waiting: ToPlugin[] = [];
    this.waiting = waiting;
    let saved: unknown;
    try {
      saved = await this.host.storageGet(this.id);
    } catch (error) {
      // Stopped, or started again, while the saved data loaded.
      if (this.waiting !== waiting) return;
      this.waiting = null;
      // Started with nothing, the plugin's first save would replace data that may be fine, so it
      // stays off until a read works. Restart reads again.
      const name = this.manifest?.name ?? this.name;
      const cause = error instanceof Error ? error.message : String(error);
      this.listener.crashed(
        `Couldn't read ${name}'s saved data (${cause}). It's kept as it is, and ${name} stays off so nothing is saved over it. Restart to try again.`,
      );
      return;
    }
    // Stopped, or started again, while the saved data loaded.
    if (this.waiting !== waiting) return;
    this.waiting = null;
    // From the page's own folder: the browser version is served below the website's root.
    const worker = new Worker(`${import.meta.env.BASE_URL}plugins/${this.id}.js`, { type: "module", name: this.id });
    this.worker = worker;
    worker.onmessage = (message: MessageEvent<ToHost>) => this.receive(message.data);
    worker.onerror = (error) => {
      error.preventDefault();
      this.stop();
      this.listener.crashed(`${this.manifest?.name ?? this.name} stopped responding and was turned off.`);
    };
    this.post({ type: "start", saved, atMs: Date.now(), capture: this.capture, readers: this.readers });
    for (const message of waiting) this.post(message);
    this.ticker = window.setInterval(() => this.post({ type: "tick", atMs: Date.now() }), 1000);
  }

  stop(): void {
    window.clearInterval(this.ticker);
    this.worker?.terminate();
    this.worker = null;
    this.waiting = null;
  }

  event(event: GameEvent, atMs: number): void {
    this.post({ type: "event", event, atMs });
  }

  setCapture(state: CaptureState): void {
    if (state === this.capture) return;
    this.capture = state;
    this.post({ type: "capture", state, atMs: Date.now() });
  }

  /** How the HP and MP numbers and the meso total are being read; sent on to the plugin when any of it changes. */
  setReaders(readers: Readers): void {
    if (!readersChanged(this.readers, readers)) return;
    this.readers = readers;
    this.post({ type: "readers", readers, atMs: Date.now() });
  }

  action(action: string): void {
    this.post({ type: "action", action, atMs: Date.now() });
  }

  private post(message: ToPlugin): void {
    if (this.worker !== null) this.worker.postMessage(message);
    else this.waiting?.push(message);
  }

  private receive(message: ToHost): void {
    switch (message.type) {
      case "ready":
        this.manifest = message.manifest;
        break;
      case "render":
        if (message.page === undefined) this.view = message.view;
        // Only a page the panel has a tab for: the name comes from the plugin.
        else if (message.page === "loot") this.pages.loot = message.view;
        else break;
        this.pictures.want(gameTextKeys(message.view));
        this.listener.render(message.page);
        break;
      case "summary":
        this.listener.summary(message.summary);
        break;
      case "save":
        this.host.storageSet(this.id, message.data).catch((error: unknown) => {
          this.listener.notice(`Couldn't save ${this.manifest?.name ?? this.name}'s data: ${String(error)}`);
        });
        break;
      case "notice":
        this.listener.notice(message.text, message.undo);
        break;
    }
  }
}

/** Asks before an irreversible action. Cancel has the default focus. */
export function confirmDialog(confirm: Confirm, onConfirm: () => void): void {
  const dialog = h("dialog", { class: "dialog", attrs: { "aria-labelledby": "dialog-title" } });
  const cancel = h("button", { class: "button secondary", attrs: { type: "button" }, on: { click: () => dialog.close() } }, "Cancel");
  const go = h(
    "button",
    {
      class: "button danger",
      attrs: { type: "button" },
      on: {
        click: () => {
          dialog.close();
          onConfirm();
        },
      },
    },
    confirm.confirmLabel,
  );
  // A floating card: its edge and face take the pixel-rounded corner; the dialog carries the shadow.
  dialog.append(
    h(
      "div",
      { class: "float-edge" },
      h(
        "div",
        { class: "float-card" },
        h("h2", { attrs: { id: "dialog-title" } }, confirm.title),
        h("p", { class: "label" }, "Deletes"),
        h("ul", {}, ...confirm.deletes.map((line) => h("li", {}, line))),
        h("p", { class: "label" }, "Keeps"),
        h("ul", {}, ...confirm.keeps.map((line) => h("li", {}, line))),
        h("p", {}, "This can't be undone."),
        h("div", { class: "dialog-actions" }, cancel, go),
      ),
    ),
  );
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  cancel.focus();
}

/**
 * Which folding sections are open, by title: kept by the panel, so a view drawn again (once a
 * second) keeps the player's choice. A title not in it starts as its section says.
 */
export type Folds = Map<string, boolean>;

/** Draws a plugin's components. `act` sends a button's action back to the plugin. */
export function renderView(
  nodes: ViewNode[],
  act: (action: string) => void,
  pictures: Pick<NamePictures, "get"> | null = null,
  path = "v",
  folds: Folds | null = null,
): Node[] {
  return nodes.map((node, i) => renderNode(node, act, `${path}.${i}`, pictures, folds));
}

const SECTION_ICONS: Record<SectionIcon, Parameters<typeof icon>[0]> = { history: "history", loot: "loot", potion: "potion" };

/**
 * A section with an icon or a fold: a divider heading like the Session overview's, its icon and
 * title, and with a fold a Hide details / Show details button that hides only what's under it.
 */
function dividedSection(node: SectionNode, body: Node[], key: string, folds: Folds | null): Node {
  const heading = h("h2", { class: "splitter-heading" }, node.icon === undefined ? null : icon(SECTION_ICONS[node.icon]), node.title);
  if (node.fold === undefined) return h("section", { class: "block divided" }, h("div", { class: "splitter" }, heading), ...body);
  const id = `fold-${key.replaceAll(".", "-")}`;
  const content = h("div", { class: "block-body", attrs: { id } }, ...body);
  const words = h("span", {});
  const toggle = h(
    "button",
    // Keyed by its title, so a redraw finds it again and keeps the keyboard on it.
    { class: "splitter-toggle", attrs: { type: "button", "aria-controls": id, "data-key": `fold:${node.title}` } },
    words,
    h("span", { class: "visually-hidden" }, ` of ${node.title}`),
    icon("chevron"),
  );
  let open = folds?.get(node.title) ?? node.fold === "open";
  const paint = () => {
    content.hidden = !open;
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
    words.textContent = open ? "Hide details" : "Show details";
  };
  paint();
  toggle.addEventListener("click", () => {
    open = !open;
    folds?.set(node.title, open);
    paint();
  });
  return h("section", { class: "block divided" }, h("div", { class: "splitter" }, heading, toggle), content);
}

/**
 * A name as a picture of the game's lettering, in the text's color (a CSS mask, set through
 * CSSOM: the CSP allows no inline styles). While its picture loads, an empty box; when none is
 * kept, "Name not available".
 */
export function namePicture(cell: Exclude<Cell, string | null>, pictures: Pick<NamePictures, "get"> | null): Node {
  const picture = pictures?.get(cell.gameText);
  const suffix = cell.suffix === undefined ? null : h("span", { class: "game-text-suffix" }, cell.suffix);
  if (picture === null) {
    return h(
      "span",
      { class: "game-text-missing", attrs: { title: "This name's picture is no longer on this computer. It comes back the next time you see it." } },
      "Name not available",
      suffix,
    );
  }
  const box = h("span", {
    class: "game-text",
    attrs: { role: "img", "aria-label": cell.label ?? "A name in the game's lettering", "data-game-text": cell.gameText },
  });
  if (picture !== undefined) {
    const set = (name: string, value: string) => {
      box.style.setProperty(name, value);
      box.style.setProperty(`-webkit-${name}`, value);
    };
    const width = picture.width * NAME_EM_PER_PIXEL;
    const height = picture.height * NAME_EM_PER_PIXEL;
    box.style.width = `${width}em`;
    box.style.height = `${height}em`;
    // The picture's bottom sits below its letters (descenders, then a margin): lower it so the
    // letters sit on the text's baseline.
    box.style.verticalAlign = `${-Math.max(0, picture.height - NAME_BASELINE) * NAME_EM_PER_PIXEL}em`;
    set("mask-image", `url("${picture.png}")`);
    set("mask-size", `${width}em ${height}em`);
    set("mask-repeat", "no-repeat");
  }
  return h("span", { class: "game-text-cell" }, box, suffix);
}

/** A cell's content: its text, "?" for a value not known yet, or a name picture. */
function cellContent(cell: Cell, pictures: Pick<NamePictures, "get"> | null): Node | string {
  if (cell !== null && typeof cell === "object") return namePicture(cell, pictures);
  return value(cell);
}

/**
 * A value as shown, "?" for none. A figure marked "≈" (an estimate) is read aloud as "about ...":
 * screen readers say the sign as "almost equal to", or skip it and make an estimate sound exact.
 */
function value(text: string | null): Node | string {
  if (text === null) return "?";
  if (!text.startsWith("≈")) return text;
  return h("span", {}, h("span", { attrs: { "aria-hidden": "true" } }, "≈"), h("span", { class: "visually-hidden" }, "about "), text.slice(1));
}

function renderNode(
  node: ViewNode,
  act: (action: string) => void,
  key: string,
  pictures: Pick<NamePictures, "get"> | null,
  folds: Folds | null = null,
): Node {
  switch (node.kind) {
    case "section": {
      const body = renderView(node.children, act, pictures, key, folds);
      if (node.icon !== undefined || node.fold !== undefined) return dividedSection(node, body, key, folds);
      return h("section", { class: "block" }, h("h2", { class: "label" }, node.title), ...body);
    }
    case "row":
      return h("div", { class: "row" }, ...renderView(node.children, act, pictures, key, folds));
    case "divider":
      return h("hr", { class: "divider" });
    case "stat":
      return h(
        "div",
        { class: `stat ${node.variant ?? ""}`.trim() },
        h("span", { class: "stat-label" }, node.label),
        h("span", { class: "stat-value number", attrs: { title: node.detail } }, value(node.value)),
      );
    case "statRow":
      return h("div", { class: "stat-row" }, ...node.stats.map((s, i) => renderNode(s, act, `${key}.${i}`, pictures, folds)));
    case "progress": {
      const fraction = node.fraction === null ? 0 : Math.min(1, Math.max(0, node.fraction));
      return h(
        "div",
        { class: "progress-block" },
        h("div", { class: "progress-head" }, h("span", {}, node.label), h("span", { class: "number" }, node.text)),
        h(
          "div",
          {
            class: "progress",
            attrs: {
              role: "progressbar",
              "aria-label": node.label,
              "aria-valuemin": "0",
              "aria-valuemax": "100",
              "aria-valuenow": node.fraction === null ? null : String(Math.round(fraction * 100)),
              "aria-valuetext": node.text,
            },
          },
          fill(fraction),
        ),
      );
    }
    case "table": {
      const numeric = node.numeric ?? [];
      const details = node.details ?? [];
      const rowActions = node.rowActions;
      /** The row's icon button in a last column, when the table has any. */
      const actionCell = (action: RowAction | null | undefined) =>
        rowActions === undefined
          ? null
          : h(
              "td",
              { class: "row-action" },
              action === null || action === undefined
                ? null
                : h(
                    "button",
                    {
                      class: "row-action-button",
                      // Keyed by its action, not its place: once its row is gone, nothing else takes its focus.
                      attrs: { type: "button", "aria-label": action.label, title: action.label, "data-key": `row-action:${action.action}` },
                      on: { click: () => act(action.action) },
                    },
                    icon(action.icon),
                  ),
            );
      return h(
        "table",
        { class: "table" },
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            ...node.columns.map((c, i) => h("th", { class: numeric[i] ? "num" : "" }, c)),
            rowActions === undefined ? null : h("th", { class: "row-action" }, h("span", { class: "visually-hidden" }, "Actions")),
          ),
        ),
        h(
          "tbody",
          {},
          ...node.rows.map((row, r) =>
            h(
              "tr",
              {},
              ...row.map((cell, i) => {
                const detail = i === 0 ? details[r] : null;
                const lines = detail === null || detail === undefined ? [] : Array.isArray(detail) ? detail : [detail];
                return h(
                  "td",
                  { class: numeric[i] ? "num number" : "" },
                  cellContent(cell, pictures),
                  ...lines.filter((line) => line !== "").map((line) => h("span", { class: "cell-detail" }, line)),
                );
              }),
              actionCell(rowActions?.[r]),
            ),
          ),
        ),
      );
    }
    case "keyValue":
      return h(
        "dl",
        { class: "key-value" },
        ...node.items.flatMap(([k, v]) => [
          h("dt", {}, k),
          h("dd", { class: v !== null && typeof v === "object" ? "" : "number" }, cellContent(v, pictures)),
        ]),
      );
    case "text":
      return h("p", { class: `text ${node.variant ?? ""}`.trim() }, node.text);
    case "button": {
      const press = () => (node.confirm ? confirmDialog(node.confirm, () => act(node.action)) : act(node.action));
      const style = node.style ?? "secondary";
      return h(
        "button",
        {
          class: style === "danger-link" ? "danger-link" : `button ${style}`,
          attrs: { type: "button", "data-key": key, "aria-label": node.spoken },
          on: { click: press },
        },
        node.label,
      );
    }
    case "loading":
      return h("p", { class: "state loading", attrs: { role: "status" } }, node.text);
    case "empty":
      return h("p", { class: "state empty" }, node.text);
    case "error":
      return h("p", { class: "state error", attrs: { role: "alert" } }, node.text);
    case "partial":
      return h("p", { class: "state partial" }, node.text);
  }
}

/** A progress bar's fill. Its width is set through CSSOM: the CSP allows no inline styles. */
export function fill(fraction: number): HTMLElement {
  const bar = h("div", { class: "progress-fill" });
  bar.style.width = `${(fraction * 100).toFixed(2)}%`;
  return bar;
}
