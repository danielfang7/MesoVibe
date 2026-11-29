// The website's own files: every picture, font, stylesheet and script that its pages and
// stylesheets point at, and the issue form the footer links to, exists in the repository; and every
// link to a part of the Docs names a part that exists.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const WEB = fileURLToPath(new URL("../web/", import.meta.url));
const REPO = fileURLToPath(new URL("../", import.meta.url));
const PAGES = ["index.html", "docs/index.html"];
const STYLES = ["style.css", "docs.css"];

/** A path on the site itself, not a link elsewhere, an in-page anchor or inline data. */
function isLocal(ref) {
  return !/^(https?:|mailto:|data:|#)/.test(ref) && ref !== "/";
}

/** Where a page's reference points in web/: from the site's root, or from the page's folder. */
function onDisk(page, ref) {
  const path = ref.split("#")[0];
  return path.startsWith("/") ? join(WEB, path) : join(WEB, page, "..", path);
}

function read(file) {
  return readFileSync(join(WEB, file), "utf8");
}

// Fails when a commit leaves out a file a page uses (a new picture or font never added), or a
// rename leaves a page pointing at the old name; the page would show a broken picture or font.
test("every file the website points at exists", () => {
  const missing = [];
  let count = 0;
  for (const page of PAGES) {
    const html = read(page);
    const refs = new Set();
    for (const [, ref] of html.matchAll(/\s(?:src|href)="([^"]+)"/g)) refs.add(ref);
    for (const [, list] of html.matchAll(/\ssrcset="([^"]+)"/g)) {
      for (const candidate of list.split(",")) refs.add(candidate.trim().split(/\s+/)[0]);
    }
    for (const ref of [...refs].filter(isLocal)) {
      count++;
      if (!existsSync(onDisk(page, ref))) missing.push(`${page}: ${ref}`);
    }
  }
  for (const sheet of STYLES) {
    for (const [, ref] of read(sheet).matchAll(/url\("?([^")]+)"?\)/g)) {
      count++;
      if (!existsSync(onDisk(sheet, ref))) missing.push(`${sheet}: ${ref}`);
    }
  }
  assert.ok(count >= 12, `expected the pages' pictures, fonts, stylesheets and scripts, found ${count}`);
  assert.deepEqual(missing, []);

  const forms = PAGES.flatMap((page) => [...read(page).matchAll(/issues\/new\?template=([\w.-]+)/g)].map((m) => m[1]));
  assert.ok(forms.length > 0, "the footer links an issue form");
  for (const form of forms) assert.ok(existsSync(join(REPO, ".github", "ISSUE_TEMPLATE", form)), form);
});

// Fails when a Docs heading or page is renamed or removed while a link still points at it, from
// inside the Docs or from the home page; the link would open the Docs' first page instead.
test("every link to a part of the Docs names a part that exists", () => {
  const docs = read("docs/index.html");
  const ids = new Set([...docs.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const broken = [];
  // <use href="#i-..."> points at the page's icons, which have ids too.
  for (const [, id] of docs.matchAll(/\shref="#([^"]+)"/g)) if (!ids.has(id)) broken.push(`docs: #${id}`);
  for (const [, id] of read("index.html").matchAll(/\shref="\/docs\/#([^"]+)"/g)) if (!ids.has(id)) broken.push(`home: /docs/#${id}`);
  assert.deepEqual(broken, []);
  assert.ok(ids.has("setup") && ids.has("prices"), "the Docs have their Setup and prices pages");
});
