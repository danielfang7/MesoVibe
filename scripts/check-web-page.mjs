#!/usr/bin/env node
// Checks the browser version in headless Chrome, served at /web/ with the security headers the
// website sends there (web/vercel.json): the built folder (ui/dist-web, from
// `pnpm --filter @mesovibe/ui build:web`), or the release file packed from it
// (scripts/pack-web.mjs), so CI checks exactly what ships:
// - the page opens on the panel and asks the player to share their game window;
// - a tab beside the game keeps the app's panel, and a wider one lays it out as a dashboard: a
//   top bar, then the Session view in two columns, EXP beside mesos;
// - a share reaches the engine: a stand-in window with no game in it ends, after the wait, in
//   "Log in and enter the game", which only the engine's ticks can bring;
// - Pop out opens the mini-HUD card in a window of its own, in the page's look, and Pop in closes it;
// - the price file downloads from the page's own site, and the Prices tab answers from it;
// - Settings and Chat leave out what only the app can do;
// - a second tab waits, takes reading over with "Read here instead", and the first tab says so;
// - the page asks nothing of any other site, and its security policy blocks nothing.
// A page that doesn't load, a worker or engine that doesn't start, or a broken share flow fails it
// here rather than on a player's computer.
//
// Usage: node scripts/check-web-page.mjs <ui/dist-web | mesovibe-web-<version>.tar.gz>

import { readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, relative, sep } from "node:path";
import { gunzipSync } from "node:zlib";

import { untar } from "../web/scripts/fetch-browser.mjs";
import { CHROME, launch } from "./browser.mjs";

const source = process.argv[2];
if (!source) {
  console.error("Usage: node scripts/check-web-page.mjs <built folder | packed .tar.gz>");
  process.exit(2);
}
if (!CHROME) {
  console.error("No Chrome found; set MESOVIBE_CHROME.");
  process.exit(1);
}

/** The page's files by name: unpacked from the release file, or read from the built folder with web.html as the index. */
function pageFiles() {
  const files = new Map();
  if (source.endsWith(".tar.gz")) {
    for (const { name, bytes } of untar(gunzipSync(readFileSync(source)))) files.set(name, bytes);
    return files;
  }
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else files.set(relative(source, path).split(sep).join("/"), readFileSync(path));
    }
  };
  walk(source);
  files.set("index.html", files.get("index.html") ?? files.get("web.html"));
  return files;
}
const files = pageFiles();
if (!files.get("index.html")) {
  console.error(`No page in ${source}.`);
  process.exit(1);
}

/** The headers the website sends with the page and its files. */
const site = JSON.parse(readFileSync(new URL("../web/vercel.json", import.meta.url), "utf8"));
const pageHeaders = Object.fromEntries((site.headers.find((rule) => rule.source === "/web/(.*)")?.headers ?? []).map(({ key, value }) => [key, value]));
if (!pageHeaders["Content-Security-Policy"]) {
  console.error("web/vercel.json sends no Content-Security-Policy with /web/.");
  process.exit(1);
}

const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};
// A small price file in the price service's format, with a real game item (Ilbi Throwing Stars).
const world = (usual) => ({
  updated_at: "2026-11-25T18:08:59.000Z",
  next_update_at: "2026-11-26T00:00:00.000Z",
  history_days: ["2026-11-24", "2026-11-25"],
  items: [
    { game_id: 2070006, item_id: 1, name: "Ilbi Throwing Stars", gender: null, usual, basis: "listed", window: "week", listings: 40, sales: 12, url: "https://cozy.markets/items/1", change_7d: 0.08, low_7d: usual, high_7d: usual, history: [usual, usual] },
  ],
  movers: { up: [], down: [] },
});
const priceFile = JSON.stringify({ version: 1, source: "Cozy Markets", built_at: "2026-11-25T18:15:00.000Z", worlds: { windia: world(21_000_000), zenith: world(10_500_000) } });
const requests = [];

const server = createServer((request, response) => {
  requests.push(request.url);
  const path = decodeURIComponent(new URL(request.url, "http://x").pathname);
  if (path === "/api/prices") {
    const etag = '"sample"';
    if (request.headers["if-none-match"] === etag) return response.writeHead(304, { ETag: etag }).end();
    return response.writeHead(200, { "Content-Type": "application/json", ETag: etag }).end(priceFile);
  }
  if (!path.startsWith("/web/")) return response.writeHead(404).end();
  const name = path === "/web/" ? "index.html" : path.slice("/web/".length);
  const body = files.get(name);
  if (body === undefined) return response.writeHead(404).end();
  response.writeHead(200, { ...pageHeaders, "Content-Type": types[extname(name)] ?? "application/octet-stream" });
  response.end(body);
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}/web/`;

// The browser's window list can't be driven headless: the stand-in shares a canvas of the right
// size with nothing drawn on it, as a window that isn't the game would be.
const standIn = `
  navigator.mediaDevices.getDisplayMedia = async () => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 1366, height: 798 });
    const context = canvas.getContext("2d");
    setInterval(() => { context.fillStyle = "#" + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, "0"); context.fillRect(0, 0, 4, 4); }, 100);
    return canvas.captureStream(8);
  };
`;

// Anything the page's security policy blocks, which a page can survive in silence.
const blocked = `
  window.blocked = [];
  document.addEventListener("securitypolicyviolation", (event) => window.blocked.push(event.violatedDirective + " " + event.blockedURI));
`;

const text = (page) => page.evaluate("document.body.innerText");

/**
 * Where the top bar, the strip and the Session view's two parts sit, at the tab's width. Both parts
 * wait for a session, which nothing here can start, so they're shown just while they're measured.
 */
const layout = (page) =>
  page.evaluate(`(() => {
    const parts = [...document.querySelectorAll(".overview, .books")].map((part) => [part, part.hidden]);
    for (const [part] of parts) part.hidden = false;
    const box = (selector) => {
      const r = document.querySelector(selector)?.getBoundingClientRect();
      return r ? { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) } : null;
    };
    const columns = getComputedStyle(document.querySelector(".session")).gridTemplateColumns;
    const at = {
      width: innerWidth,
      columns: columns === "none" ? 1 : columns.split(" ").length,
      rail: box(".rail"),
      strip: box(".strip"),
      overview: box(".overview"),
      books: box(".books"),
    };
    for (const [part, hidden] of parts) part.hidden = hidden;
    return at;
  })()`);
const resize = (page, width) => page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });

/** Fails with `what` when `ok` isn't so. */
function expect(ok, what) {
  if (!ok) throw new Error(what);
  console.log(`ok: ${what}`);
}

const browser = await launch();
try {
  const first = await browser.open(url, { width: 900, height: 800, init: blocked + standIn });
  await first.until(`document.querySelector(".start-title")?.textContent === "Pick your MapleStory window"`, "the share prompt");
  expect(await first.evaluate(`document.querySelector('[data-key="share-start"]')?.checkVisibility() === true`), "the page offers to share the game window");

  // A tab beside the game shows the panel as the app does; a wider one lays it out as a dashboard.
  let at = await layout(first);
  expect(at.rail.top === 0 && at.rail.bottom <= at.strip.top + 1 && at.rail.right - at.rail.left === at.width, "a wide tab puts the views in a bar across the top");
  expect(at.columns === 2 && Math.abs(at.books.top - at.overview.top) <= 1 && at.books.left >= at.overview.right, "a wide tab puts mesos beside EXP");
  await resize(first, 1280);
  at = await layout(first);
  expect(at.columns === 2 && Math.abs(at.books.top - at.overview.top) <= 1, "a wider tab keeps the two side by side");
  await resize(first, 600);
  at = await layout(first);
  expect(at.rail.top === 0 && at.rail.left >= at.overview.right && at.books.top >= at.overview.bottom, "a narrow tab keeps the app's panel, its rail at the side");
  await resize(first, 900);

  expect(await first.click("Share game window"), "the share button can be pressed");
  await first.until(`document.querySelector(".start-title")?.textContent === "Log in and enter the game"`, "the engine's ticks to say no game was found", 30_000);
  expect((await text(first)).includes("Share another window"), "a share without the game reaches the engine and says so");

  // The browser opens the pop-out only from a press of the player's, which a plain script click isn't.
  const press = (text) =>
    first.send("Runtime.evaluate", {
      expression: `[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === ${JSON.stringify(text)})?.click()`,
      userGesture: true,
    });
  await press("Pop out");
  await first.until(`documentPictureInPicture.window?.document.querySelector(".hud .hud-note")?.textContent`, "the mini-HUD window", 10_000);
  const popOut = await first.evaluate(`(() => {
    const win = documentPictureInPicture.window;
    const page = win.document;
    const hud = page.querySelector(".hud");
    return {
      text: hud.innerText,
      classes: page.documentElement.className,
      look: page.documentElement.dataset.look === document.documentElement.dataset.look,
      surface: win.getComputedStyle(hud).backgroundColor,
      size: [win.innerWidth, win.innerHeight],
    };
  })()`);
  expect(popOut.classes.includes("pop-out") && popOut.look, "the mini-HUD window has the page's look");
  expect(popOut.surface !== "rgba(0, 0, 0, 0)", `the mini-HUD window has the page's styles (${popOut.surface})`);
  expect(popOut.text.trim() !== "", `the mini-HUD window shows the card, "${popOut.text.trim()}", ${popOut.size.join("x")}`);
  await first.until(`document.querySelector('[data-key="strip-pop-out"]').textContent.trim() === "Pop in"`, "the strip to offer Pop in");
  await press("Pop in");
  await first.until(`!documentPictureInPicture.window && document.querySelector('[data-key="strip-pop-out"]').textContent.trim() === "Pop out"`, "the mini-HUD window to close");
  expect(true, "Pop in closes the mini-HUD window");

  expect(await first.click("Prices"), "Prices opens");
  await first.evaluate(`(() => { const input = document.querySelector("#price-search"); input.value = "Ilbi Throwing"; input.dispatchEvent(new Event("input")); })()`);
  const found = await first.until(
    `(() => { const t = document.querySelector(".price-main")?.innerText ?? ""; return t.includes("Ilbi Throwing Stars") && /21[,.]?0|21m|21\.0M/i.test(t) && t; })()`,
    "the Prices tab to find the item with its price",
  );
  const row = found.split("\n").findIndex((line) => line.includes("Ilbi Throwing Stars"));
  expect(true, `the Prices tab answers from the downloaded file: ${found.split("\n").slice(row, row + 3).join(" | ")}`);
  expect(requests.filter((url) => url.startsWith("/api/prices")).every((url) => url === "/api/prices"), "the price file is asked for with no query string");

  expect(await first.click("Settings"), "Settings opens");
  const settings = await text(first);
  for (const appOnly of ["Safe mode", "Open with MapleStory Classic", "Stay beside the game", "Over the game", "Mini-HUD when there's no room", "Item prices", "Chat over the game", "Check now"]) {
    expect(!settings.includes(appOnly), `Settings leaves out "${appOnly}"`);
  }
  expect(settings.includes("Look"), "Settings keeps the look");
  expect(settings.includes("Show the item I point at in Prices"), "Settings has the browser's price setting");
  expect(await first.evaluate(`document.querySelector('[data-key="fold-Privacy"]').parentElement.textContent.includes("Your data stays in this browser.")`), "Privacy says where things are kept");
  expect(/\d+\.\d+\.\d+/.test(settings), "Settings shows the version");

  const second = await browser.open(url, { width: 900, height: 800, init: blocked });
  await second.until(`document.body.innerText.includes("MesoVibe is already reading in another tab.")`, "the second tab to wait");
  expect(await second.click("Read here instead"), "the second tab can take reading over");
  await second.until(`document.querySelector(".start-title")?.textContent === "Pick your MapleStory window"`, "the second tab's panel");
  await first.until(`document.body.innerText.includes("Reading moved to another tab.")`, "the first tab to say reading moved");
  expect(true, "the first tab stopped and says reading moved");

  const origin = new URL(url).origin;
  const elsewhere = await second.evaluate(
    `performance.getEntriesByType("resource").map((entry) => entry.name).filter((name) => !name.startsWith(${JSON.stringify(origin)}) && !name.startsWith("data:") && !name.startsWith("blob:"))`,
  );
  expect(elsewhere.length === 0, `the page asks only its own site${elsewhere.length ? `: ${elsewhere.join(", ")}` : ""}`);

  const violations = [...(await first.evaluate("window.blocked")), ...(await second.evaluate("window.blocked"))];
  expect(violations.length === 0, `the website's security policy blocks nothing${violations.length ? `: ${violations.join("; ")}` : ""}`);

  const errors = [...first.errors, ...second.errors];
  expect(errors.length === 0, `no uncaught errors${errors.length ? `: ${errors.join("; ")}` : ""}`);
} finally {
  await browser.close();
  server.close();
}
