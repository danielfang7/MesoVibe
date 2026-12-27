// Holds a view's background redraws while the player is pressing something. A redraw makes the view's
// buttons anew, and one that lands between a press and its release takes away the button being
// pressed: the browser then sends no click, and the press does nothing.

/** What a press can act on. A press on anything else, such as text being selected, holds nothing. */
const PRESSABLE = "a, button, input, label, summary, [role=option]";
/** A little after the release, when its click has been sent (a touch screen sends it later). */
const AFTER_RELEASE_MS = 50;
/** The longest hold, so a release the page never hears about can't leave a view standing still. */
const LONGEST_MS = 5_000;

/**
 * Watches for presses, by pointer or by the space bar, which clicks when it's let go. The function
 * it returns runs a redraw at once, or right after the press under way; each redraw waiting runs
 * once, so pass the same function each time.
 */
export function redrawsBetweenPresses(): (redraw: () => void) => void {
  const waiting = new Set<() => void>();
  let pressed = false;
  let timer = 0;
  const release = () => {
    window.clearTimeout(timer);
    pressed = false;
    const due = [...waiting];
    waiting.clear();
    for (const redraw of due) redraw();
  };
  const releaseIn = (ms: number) => {
    window.clearTimeout(timer);
    timer = window.setTimeout(release, ms);
  };
  const press = (target: EventTarget | null) => {
    if (!(target instanceof Element) || target.closest(PRESSABLE) === null) return;
    pressed = true;
    releaseIn(LONGEST_MS);
  };
  const letGo = () => {
    if (pressed) releaseIn(AFTER_RELEASE_MS);
  };
  window.addEventListener("pointerdown", (event) => event.button === 0 && press(event.target), true);
  window.addEventListener("pointerup", letGo, true);
  window.addEventListener("pointercancel", letGo, true);
  window.addEventListener("keydown", (event) => event.key === " " && !event.repeat && press(event.target), true);
  window.addEventListener("keyup", (event) => event.key === " " && letGo(), true);
  window.addEventListener("blur", letGo);
  return (redraw) => {
    if (pressed) waiting.add(redraw);
    else redraw();
  };
}
