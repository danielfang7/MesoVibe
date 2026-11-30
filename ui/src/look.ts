// The panel's and the mini-HUD's look (Settings > Display). /look.js sets it before a page is first
// drawn, from the copy the panel keeps in browser storage; this applies the real choice once it's
// known, and the panel keeps the copy up to date. The price label and the chat overlay never load
// either: the label keeps the game tooltip's navy and the chat overlay copies the game's chat.
import type { Look } from "./ipc.js";

/** Where /look.js reads the look from before the page is drawn. */
export const LOOK_KEY = "mesovibe.look";

/** Shows the page in `look`, at once. The panel also keeps it for the next window to open. */
export function applyLook(look: Look, keep = false): void {
  document.documentElement.setAttribute("data-look", look);
  if (!keep) return;
  try {
    localStorage.setItem(LOOK_KEY, look);
  } catch {
    // Storage turned off: the next window starts Light, then takes the settings' look.
  }
}
