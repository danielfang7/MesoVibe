// Builds elements with text nodes only. Nothing in the panel is ever parsed as HTML, so text read
// from the screen or sent by a plugin can't become markup.

type Child = Node | string | number | null | undefined | false;

export interface Props {
  class?: string;
  /** Attributes, like aria-label, role, title or type. `false` and `null` leave one out. */
  attrs?: Record<string, string | boolean | null | undefined>;
  on?: Partial<Record<keyof HTMLElementEventMap, (event: Event) => void>>;
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (props.class) element.className = props.class;
  for (const [name, value] of Object.entries(props.attrs ?? {})) {
    // The app's content security policy (style-src 'self') drops style attributes, so a page that
    // set one would look right in a browser and wrong in MesoVibe. Set element.style instead.
    if (name === "style") throw new Error("set element.style, not a style attribute: the app's security policy drops those");
    if (value === true) element.setAttribute(name, "");
    else if (typeof value === "string") element.setAttribute(name, value);
  }
  for (const [name, handler] of Object.entries(props.on ?? {})) {
    if (handler) element.addEventListener(name, handler);
  }
  append(element, ...children);
  return element;
}

export function append(parent: Node, ...children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    parent.appendChild(typeof child === "object" ? child : document.createTextNode(String(child)));
  }
}

/** Replaces `parent`'s children, keeping keyboard focus on the element with the same data-key. */
export function replace(parent: Element, ...children: Child[]): void {
  const focused = document.activeElement;
  const key = focused instanceof HTMLElement && parent.contains(focused) ? focused.dataset.key : undefined;
  parent.replaceChildren();
  append(parent, ...children);
  if (key !== undefined) {
    const again = parent.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
    // Without scrolling: the Session Tracker redraws its view every second, and a plain focus()
    // would scroll back to the focused button each time, so a player who pressed Show more and
    // scrolled up was pulled back down.
    again?.focus({ preventScroll: true });
  }
}

/** A small line icon, drawn with SVG elements (no markup strings). */
export type IconName =
  | "session"
  | "prices"
  | "chat"
  | "sees"
  | "settings"
  | "reset"
  | "end"
  | "pause"
  | "resume"
  | "chevron"
  | "history"
  | "pop-out"
  | "search";

export function icon(name: IconName): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "icon");
  const shapes: Record<typeof name, [string, Record<string, string>][]> = {
    // A pulse line: the session's pace.
    session: [["path", { d: "M2.5 12h4l2.5-7 5 14 2.5-7h5" }]],
    // A price tag with its hole: Prices.
    prices: [
      ["path", { d: "M3 4v7l10 10 8-8L11 3H4z" }],
      ["circle", { cx: "7.5", cy: "7.5", r: "1.5" }],
    ],
    search: [
      ["circle", { cx: "10.5", cy: "10.5", r: "6.5" }],
      ["path", { d: "M15.5 15.5L21 21" }],
    ],
    // A speech bubble with a tail: the Chat Hub.
    chat: [["path", { d: "M4 5h16v11H10l-5 4v-4H4z" }]],
    sees: [
      ["path", { d: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z" }],
      ["circle", { cx: "12", cy: "12", r: "3" }],
    ],
    // Two sliders: Settings.
    settings: [
      ["path", { d: "M4 7h8M16 7h4M4 17h3M11 17h9" }],
      ["circle", { cx: "14", cy: "7", r: "2" }],
      ["circle", { cx: "9", cy: "17", r: "2" }],
    ],
    reset: [["path", { d: "M4 12a8 8 0 1 0 2.3-5.7M4 4v4h4" }]],
    // A cross: End the session (it's saved to History).
    end: [["path", { d: "M6.5 6.5l11 11M17.5 6.5l-11 11" }]],
    // Two bars, and a play triangle: pause and resume the session.
    pause: [["path", { d: "M9 5v14M15 5v14" }]],
    resume: [["path", { d: "M8 5l11 7-11 7z" }]],
    // A chevron pointing down; turned up while its section is open.
    chevron: [["path", { d: "M6 9l6 6 6-6" }]],
    // A clock turning back: History.
    history: [["path", { d: "M3.5 12a8.5 8.5 0 1 0 2.5-6M3.5 4v4h4M12 8v4l2.8 1.8" }]],
    // A window with an arrow leaving it: the mini-HUD in a window of its own.
    "pop-out": [["path", { d: "M11 5H5v14h14v-6M14 4h6v6M20 4l-8 8" }]],
  };
  for (const [tag, attrs] of shapes[name]) {
    const shape = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) shape.setAttribute(k, v);
    svg.appendChild(shape);
  }
  return svg;
}
