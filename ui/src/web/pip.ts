// The browser version's mini-HUD: the app's card (../hudcard.ts) in a small window that stays on top
// of the game, through the browser's Document Picture-in-Picture. The browser frames the window,
// keeps it above other windows and lets the player move and close it; it closes with the tab.
// Chrome and Edge have it, and Firefox from version 151. Safari doesn't, and there the panel offers
// no pop-out.
import { HudCard } from "../hudcard.js";
import type { HudSummary, Status } from "../ipc.js";

/** The card's width, and its height at its tallest (a tip and the potion hint). */
export const POP_OUT_SIZE = { width: 288, height: 202 };

/** What the page uses of the browser's Document Picture-in-Picture. */
export interface PictureInPicture {
  requestWindow(options: { width: number; height: number }): Promise<Window>;
}

/** The pop-out window, and the card it shows whether or not it's open. */
export class PopOut {
  private readonly pip: PictureInPicture;
  private readonly card = new HudCard();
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
  }

  heardSummary(summary: HudSummary | null): void {
    this.card.heardSummary(summary);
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
    page.body.append(root);
    this.window = win;
    win.addEventListener(
      "pagehide",
      () => {
        lookWatch.disconnect();
        this.card.mount(null);
        this.window = null;
        this.tell(false);
      },
      { once: true },
    );
    // Drawn once the styles are in, so the card never shows unstyled.
    await Promise.all(styles.filter((node): node is HTMLLinkElement => node.tagName === "LINK").map(loaded));
    if (this.window !== win) return;
    this.card.mount(root);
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
