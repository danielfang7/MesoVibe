#!/usr/bin/env node
// Checks the hosted build of the browser test page before CI publishes it: serves the built folder
// from a subfolder, as GitHub Pages does, and plays the page's demo in headless Chrome until the
// engine finds the game area, reads EXP, and reads the colors as exact. The demo shares a Retina
// window as NV12 video, so this runs the copy of a frame's video planes into the engine and its
// conversion there in a real browser. A wrong asset path, a worker or engine module that doesn't
// load, a planes layout Chrome refuses, or an engine that no longer reads the demo fails it here
// instead of on a tester's computer.
//
// Usage: node scripts/check-web-test-page.mjs ui/dist-web-test

import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";

import { CHROME, launch } from "./browser.mjs";

const folder = process.argv[2];
if (!folder) {
  console.error("Usage: node scripts/check-web-test-page.mjs <built folder>");
  process.exit(2);
}
if (!CHROME) {
  console.error("No Chrome found; set MESOVIBE_CHROME.");
  process.exit(1);
}

const root = resolve(folder);
const prefix = "/MesoVibe/";
const types = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm" };
const server = createServer((request, response) => {
  const path = decodeURIComponent(new URL(request.url, "http://x").pathname);
  const file = resolve(join(root, path.slice(prefix.length)));
  if (!path.startsWith(prefix) || !file.startsWith(root)) return response.writeHead(404).end();
  try {
    const body = readFileSync(file);
    response.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream" });
    response.end(body);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));

const browser = await launch();
try {
  const page = await browser.open(`http://127.0.0.1:${server.address().port}${prefix}web-test.html`);
  await page.until(`document.querySelector("#demo")`, "the page");
  if (!(await page.click("Demo (no game)"))) throw new Error("the page has no demo button");
  const text = await page.until(
    `(() => { const t = document.body.innerText; return /Game area\\s+\\d+x\\d+/.test(t) && /EXP\\s+Lv \\d+/.test(t) && /Colors\\s+exact/.test(t) && t; })()`,
    "the demo to find the game area, read EXP and read the colors as exact",
    60_000,
  );
  for (const line of text.split("\n")) {
    if (/^(Built from|Local build|Copy into BGRA|Colors|Game area|Found after|EXP)/.test(line)) console.log(line);
  }
} finally {
  await browser.close();
  server.close();
}
