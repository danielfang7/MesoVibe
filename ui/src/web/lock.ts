// One MesoVibe reading at a time in this browser, as the app allows one copy of itself: two tabs
// saving the same session history would each overwrite the other's sessions. A Web Lock is held
// for as long as a tab reads, and the browser lets it go when the tab closes.
//
// A second tab doesn't start its panel; it says so, with "Read here instead", which takes the lock.
// The tab that loses it reloads at once, which stops its engine and its plugins before they can
// save again, and comes back saying reading moved.

/** The lock's name, shared by every MesoVibe tab of this site. */
export const LOCK = "mesovibe-reading";

/** Says, across the reload, that this tab's reading was taken over. */
export const MOVED_KEY = "mesovibe-reading-moved";

/** What the lock needs of `navigator.locks`, so a test can stand one in. */
export interface Locks {
  request(name: string, options: { ifAvailable?: boolean; steal?: boolean }, callback: (lock: unknown) => Promise<unknown> | unknown): Promise<unknown>;
}

/**
 * Takes the lock, or with `steal` takes it from the tab holding it. Resolves true once this tab
 * holds it, false when another tab does. `lost` runs if another tab takes it later.
 */
export function takeLock(locks: Locks | undefined, steal: boolean, lost: () => void): Promise<boolean> {
  // A browser without Web Locks (Safari before 15.4) can't tell tabs apart; it reads.
  if (locks === undefined) return Promise.resolve(true);
  return new Promise((resolve) => {
    let held = false;
    locks
      .request(LOCK, steal ? { steal: true } : { ifAvailable: true }, (lock) => {
        if (lock === null) {
          resolve(false);
          return undefined;
        }
        held = true;
        resolve(true);
        // Held until the tab closes, or another tab takes it.
        return new Promise(() => {});
      })
      .catch(() => {
        if (held) lost();
        else resolve(false);
      });
  });
}

/** Words for a tab that doesn't hold the lock: another tab reads, or took reading from this one. */
export function lockWords(moved: boolean): string {
  return moved ? "Reading moved to another tab." : "MesoVibe is already reading in another tab.";
}
