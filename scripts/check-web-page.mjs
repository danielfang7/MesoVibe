#!/usr/bin/env node
// Checks the built browser version (ui/dist-web, from `pnpm --filter @mesovibe/ui build:web`) in
// headless Chrome:
// - the page opens on the panel and asks the player to share their game window;
// - a share reaches the engine: a stand-in window with no game in it ends, after the wait, in the
//   strip's "Waiting for the game's status bar", which only the engine's ticks can bring;
// - Settings and Chat leave out what only the app can do;
// - a second tab waits, takes reading over with "Read here instead", and the first tab says so.
// A page that doesn't load, a worker or engine that doesn't start, or a broken share flow fails it
// here rather than on a player's computer.
//
// Usage: node scripts/check-web-page.mjs ui/dist-web

import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";

import { CHROME, launch } from "./browser.mjs";

const folder = process.argv[2];
if (!folder) {
  console.error("Usage: node scripts/check-web-page.mjs <built folder>");
  process.exit(2);
}
if (!CHROME) {
  console.error("No Chrome found; set MESOVIBE_CHROME.");
  process.exit(1);
}

const root = resolve(folder);
const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};
const server = createServer((request, response) => {
  const path = decodeURIComponent(new URL(request.url, "http://x").pathname);
  const file = resolve(join(root, path));
  if (!file.startsWith(root)) return response.writeHead(404).end();
  try {
    const body = readFileSync(file);
    response.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream" });
    response.end(body);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}/web.html`;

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

const text = (page) => page.evaluate("document.body.innerText");
const strip = (page) => page.evaluate(`document.querySelector(".strip")?.innerText ?? ""`);

/** Fails with `what` when `ok` isn't so. */
function expect(ok, what) {
  if (!ok) throw new Error(what);
  console.log(`ok: ${what}`);
}

const browser = await launch();
try {
  const first = await browser.open(url, { width: 900, height: 800, init: standIn });
  await first.until(`document.querySelector(".strip")?.innerText.includes("Share your game window to start reading.")`, "the share prompt");
  expect(await first.evaluate(`!!document.querySelector('[data-key="share-start"]')`), "the strip offers to share the game window");

  expect(await first.click("Share your game window"), "the share button can be pressed");
  await first.until(`document.querySelector(".strip")?.innerText.includes("Waiting for the game's status bar.")`, "the engine's ticks to say no game was found", 30_000);
  expect((await strip(first)).includes("Share a different window"), "a share without the game reaches the engine and says so");

  expect(await first.click("Settings"), "Settings opens");
  const settings = await text(first);
  for (const appOnly of ["Safe mode", "Open with MapleStory Classic", "Keep MesoVibe with the game", "Mini-HUD when there's no room", "Prices next to item tooltips", "Check now"]) {
    expect(!settings.includes(appOnly), `Settings leaves out "${appOnly}"`);
  }
  expect(settings.includes("Look"), "Settings keeps the look");
  expect(settings.includes("Everything MesoVibe keeps stays in this browser."), "Privacy says where things are kept");
  expect(/Version\s+\d+\.\d+\.\d+/.test(settings), "About shows the version");
  expect(await first.click("Chat"), "Chat opens");
  expect(!(await text(first)).includes("Show chat over the game"), "Chat leaves out the overlay over the game");

  const second = await browser.open(url, { width: 900, height: 800 });
  await second.until(`document.body.innerText.includes("MesoVibe is already reading in another tab.")`, "the second tab to wait");
  expect(await second.click("Read here instead"), "the second tab can take reading over");
  await second.until(`document.querySelector(".strip")?.innerText.includes("Share your game window to start reading.")`, "the second tab's panel");
  await first.until(`document.body.innerText.includes("Reading moved to another tab.")`, "the first tab to say reading moved");
  expect(true, "the first tab stopped and says reading moved");

  const errors = [...first.errors, ...second.errors];
  expect(errors.length === 0, `no uncaught errors${errors.length ? `: ${errors.join("; ")}` : ""}`);
} finally {
  await browser.close();
  server.close();
}
