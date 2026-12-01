// The panel's and the mini-HUD's look (Settings > Display). /look.js sets it before a page is first
// drawn, from the copy the panel keeps in browser storage; this applies the real choice once it's
// known, and the panel keeps the copy up to date. The price label and the chat overlay never load
// either: the label keeps the game tooltip's navy and the chat overlay copies the game's chat.
import type { Look } from "./ipc.js";

/** Where /look.js reads the look from before the page is drawn. */
export const LOOK_KEY = "mesovibe.look";

/**
 * The look to show: the one picked, or with none picked, Dark on an install set up before there
 * was a choice (the look it had, so an update doesn't change it before the player is asked) and
 * Light before a first start. The same rule as Settings::shown_look in app/src/store.rs, which
 * answers the mini-HUD.
 */
export function shownLook(settings: { look: Look | null; firstRunDone: boolean }): Look {
  return settings.look ?? (settings.firstRunDone ? "dark" : "light");
}

/**
 * Shows the page in `look`, at once. With `keep`, it's also kept for the next window to open: the
 * panel and the mini-HUD keep the look the app gave them.
 */
export function applyLook(look: Look, keep = false): void {
  document.documentElement.setAttribute("data-look", look);
  if (!keep) return;
  try {
    localStorage.setItem(LOOK_KEY, look);
  } catch {
    // Storage turned off: the next window starts Light, then takes the settings' look.
  }
}
