// The browser version's mini-HUD: the app's card (../hudcard.ts) in a small window that stays on top
// of the game, through the browser's Document Picture-in-Picture. The browser frames the window,
// keeps it above most other windows and lets the player move and close it; it closes with the tab.
// On a Mac the game in front is above it, so there it's for beside the game (app/src/dock.rs says
// how the app's own windows get over it, which no page can ask for). A page can't move it either, so
// the price of the item the player points at is along its bottom, not under the game's tooltip.
// Chrome and Edge have it, and Firefox from version 151. Safari doesn't, and there the panel offers
// no pop-out.
import { h, replace } from "../dom.js";
import { HudCard } from "../hudcard.js";
import type { HudSummary, LabelSays, Status } from "../ipc.js";
import { labelRows } from "../labelcard.js";
import { labelStays } from "./label-stays.js";

/** The card's width, and its height while all is well with a price under it. That's taller than the
 * card at its tallest (a tip and the potion hint) without one. */
export const POP_OUT_SIZE = { width: 288, height: 220 };

/** What the page uses of the browser's Document Picture-in-Picture. */
export interface PictureInPicture {
  requestWindow(options: { width: number; height: number }): Promise<Window>;
}

/** The pop-out window, and the card it shows whether or not it's open. */
export class PopOut {
  private readonly pip: PictureInPicture;
  private readonly card = new HudCard();
  private readonly stays = labelStays();
  /** The price shown along the bottom, and where it's drawn while the window is open. */
  private price: LabelSays | null = null;
  private priceRoot: HTMLElement | null = null;
  private window: Window | null = null;
  private opening: Promise<void> | null = null;
  private readonly listeners: ((open: boolean) => void)[] = [];

  constructor(pip: PictureInPicture) {
    this.pip = pip;
  }

  get isOpen(): boolean {
    return this.window !== null;
  }

  /** Opens the window. Only from a press of the player's: the browser refuses one without. */
  open(): Promise<void> {
    if (this.window !== null) return Promise.resolve();
    this.opening ??= this.show().finally(() => (this.opening = null));
    return this.opening;
  }

  close(): void {
    this.window?.close();
  }

  /** Called with true once the window opens, and false once it closes, however it closed. */
  onChange(handler: (open: boolean) => void): void {
    this.listeners.push(handler);
  }

  heardStatus(status: Status): void {
    this.card.heardStatus(status);
    this.fit();
  }

  heardSummary(summary: HudSummary | null): void {
    this.card.heardSummary(summary);
    this.fit();
  }

  /** What the price label says of the item the player points at, or null for none, each tick. */
  heardLabel(label: LabelSays | null, atMs: number): void {
    const price = this.stays(label, atMs);
    if (JSON.stringify(price) === JSON.stringify(this.price)) return;
    this.price = price;
    this.paintPrice();
  }

  /** The app's price label with the item's name over it: no tooltip here says which item it is. */
  private paintPrice(): void {
    if (this.priceRoot === null) return;
    if (this.price === null) replace(this.priceRoot);
    else {
      const { rows, muted } = labelRows(this.price);
      const name = this.price.name === undefined ? null : h("div", { class: "pop-price-name", attrs: { "data-key": "label-name" } }, this.price.name);
      replace(this.priceRoot, h("div", { class: `pop-price${muted ? " stale" : ""}` }, name, ...rows));
    }
    this.fit();
  }

  /** While a price would cover part of the card's last row, the row makes way whole. */
  private fit(): void {
    if (this.priceRoot === null) return;
    const page = this.priceRoot.ownerDocument;
    const price = this.priceRoot.firstElementChild?.getBoundingClientRect();
    const figures = page.querySelector(".hud-grid")?.getBoundingClientRect();
    page.documentElement.classList.toggle("covered", price !== undefined && figures !== undefined && figures.bottom > price.top);
  }

  private async show(): Promise<void> {
    const win = await this.pip.requestWindow(POP_OUT_SIZE);
    const page = win.document;
    page.title = "MesoVibe mini-HUD";
    page.documentElement.className = "hud-page pop-out";
    // The page's look, now and as the player changes it in Settings.
    const look = () => {
      const chosen = document.documentElement.getAttribute("data-look");
      if (chosen !== null) page.documentElement.setAttribute("data-look", chosen);
    };
    look();
    const lookWatch = new MutationObserver(look);
    lookWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-look"] });
    const styles = styleCopies(document, page);
    page.head.append(...styles);
    const root = page.createElement("div");
    root.id = "hud";
    // Outside the card, which is a live region: a price isn't announced as the player points
    // around. The Prices tab is the accessible way in.
    const price = page.createElement("div");
    price.id = "price";
    page.body.append(root, price);
    this.window = win;
    win.addEventListener(
      "pagehide",
      () => {
        lookWatch.disconnect();
        this.card.mount(null);
        this.priceRoot = null;
        this.window = null;
        this.tell(false);
      },
      { once: true },
    );
    // Drawn once the styles are in, so the card never shows unstyled.
    await Promise.all(styles.filter((node): node is HTMLLinkElement => node.tagName === "LINK").map(loaded));
    if (this.window !== win) return;
    this.card.mount(root);
    this.priceRoot = price;
    this.paintPrice();
    this.tell(true);
  }

  private tell(open: boolean): void {
    for (const listener of this.listeners) listener(open);
  }
}

/** The page's styles for the pop-out: a linked sheet by its address, so its fonts are found, and the rest copied. */
function styleCopies(from: Document, to: Document): HTMLElement[] {
  return [...from.styleSheets].map((sheet) => {
    if (sheet.href !== null) {
      const link = to.createElement("link");
      link.rel = "stylesheet";
      link.href = sheet.href;
      return link;
    }
    const style = to.createElement("style");
    style.textContent = [...sheet.cssRules].map((rule) => rule.cssText).join("\n");
    return style;
  });
}

/** Settles once a linked sheet loaded or failed to. */
function loaded(link: HTMLLinkElement): Promise<void> {
  return new Promise((resolve) => {
    link.addEventListener("load", () => resolve(), { once: true });
    link.addEventListener("error", () => resolve(), { once: true });
  });
}
