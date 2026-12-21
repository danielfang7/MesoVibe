// The website's own files: every picture, font, stylesheet and script that its pages and
// stylesheets point at, and the issue form the footer links to, exists in the repository; and every
// link to a part of the Docs names a part that exists.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const WEB = fileURLToPath(new URL("../web/", import.meta.url));
const REPO = fileURLToPath(new URL("../", import.meta.url));
const PAGES = ["index.html", "docs/index.html", "donate/index.html"];
const STYLES = ["style.css", "docs.css"];

/** A path on the site itself, not a link elsewhere, an in-page anchor or inline data. */
function isLocal(ref) {
  return !/^(https?:|mailto:|data:|#)/.test(ref) && ref !== "/";
}

/** A link to the browser version, which the site's build adds at /web/. */
function isBrowserPage(ref) {
  return /^\/web(\/|$)/.test(ref.split("#")[0]);
}

/** Where a page's reference points in web/: from the site's root, or from the page's folder. */
function onDisk(page, ref) {
  const path = ref.split("#")[0];
  return path.startsWith("/") ? join(WEB, path) : join(WEB, page, "..", path);
}

function read(file) {
  return readFileSync(join(WEB, file), "utf8");
}

// Fails when a commit leaves out a file a page uses (a new picture or font never added), a
// rename leaves a page pointing at the old name, or a page links to the browser version before a
// release is named for it; the page would show a broken picture or a link that goes nowhere.
test("every file the website points at exists", () => {
  const missing = [];
  const browserLinks = [];
  let count = 0;
  for (const page of PAGES) {
    const html = read(page);
    const refs = new Set();
    for (const [, ref] of html.matchAll(/\s(?:src|href|poster)="([^"]+)"/g)) refs.add(ref);
    for (const [, list] of html.matchAll(/\ssrcset="([^"]+)"/g)) {
      for (const candidate of list.split(",")) refs.add(candidate.trim().split(/\s+/)[0]);
    }
    for (const ref of [...refs].filter(isLocal)) {
      count++;
      if (isBrowserPage(ref)) browserLinks.push(`${page}: ${ref}`);
      else if (!existsSync(onDisk(page, ref))) missing.push(`${page}: ${ref}`);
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
  // The browser version isn't in the repository: the site's build unpacks the release that
  // web/browser.json names. Until a release is named there, /web/ would be a 404.
  const pin = JSON.parse(read("browser.json"));
  if (browserLinks.length > 0) {
    assert.equal(typeof pin.version, "string", `web/browser.json names no release, but pages link to it: ${browserLinks.join(", ")}`);
  }

  const forms = PAGES.flatMap((page) => [...read(page).matchAll(/issues\/new\?template=([\w.-]+)/g)].map((m) => m[1]));
  assert.ok(forms.length > 0, "the footer links an issue form");
  for (const form of forms) assert.ok(existsSync(join(REPO, ".github", "ISSUE_TEMPLATE", form)), form);
});

// The fonts and pictures the app's and the browser version's pages, stylesheet and code point at
// ship with them, and every font ships with its license. Fails if one is missing, since the build
// doesn't fail on a missing public file (the panel just falls back to another font).
test("every file the app points at exists, and every font has its license", () => {
  const UI = join(REPO, "ui");
  const refs = [];
  for (const page of ["index.html", "hud.html", "chat.html", "label.html", "web.html"]) {
    for (const [, ref] of readFileSync(join(UI, page), "utf8").matchAll(/\s(?:src|href)="(\/[^"]+)"/g)) refs.push([page, ref]);
  }
  for (const [, ref] of readFileSync(join(UI, "src", "style.css"), "utf8").matchAll(/url\("?(\/[^")]+)"?\)/g)) refs.push(["src/style.css", ref]);
  // Pictures and fonts the app's code takes from its public folder, like the logo on the mini-HUD.
  for (const file of readdirSync(join(UI, "src")).filter((name) => name.endsWith(".ts"))) {
    const code = readFileSync(join(UI, "src", file), "utf8");
    for (const [, ref] of code.matchAll(/["'`](\/[\w./-]+\.(?:svg|png|webp|woff2))["'`]/g)) refs.push([`src/${file}`, ref]);
    // From the page's own folder, which for the browser version is below the website's root.
    for (const [, ref] of code.matchAll(/\$\{import\.meta\.env\.BASE_URL\}([\w./-]+\.(?:svg|png|webp|woff2))/g)) refs.push([`src/${file}`, `/${ref}`]);
  }
  assert.ok(refs.length >= 12, `expected the app's scripts, stylesheet, fonts and logo, found ${refs.length}`);
  assert.ok(refs.some(([, ref]) => ref === "/logo.svg"), "the mini-HUD's logo is among them");
  // From the app's root: its public folder, or its own files (/src/...).
  const missing = refs.filter(([, ref]) => !existsSync(join(UI, "public", ref)) && !existsSync(join(UI, ref)));
  assert.deepEqual(missing.map(([from, ref]) => `${from}: ${ref}`), []);

  // Each font's SIL Open Font License beside it: "dm-mono-400.woff2" in licenses/dmmono-OFL.txt.
  const unlicensed = [];
  for (const fonts of [join(UI, "public", "fonts"), join(WEB, "fonts")]) {
    for (const font of readdirSync(fonts).filter((name) => name.endsWith(".woff2"))) {
      const family = font.replace(/(-\d+)?\.woff2$/, "").replaceAll("-", "");
      if (!existsSync(join(fonts, "licenses", `${family}-OFL.txt`))) unlicensed.push(join(fonts, font));
    }
  }
  assert.deepEqual(unlicensed, []);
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

// Fails when a link on the home page jumps to a part of it that doesn't exist (a "Why?" link after a
// download, or "See everything it reads"); the visitor would land at the top instead of the answer.
test("every link within the home page names a part that exists", () => {
  const home = read("index.html");
  const ids = new Set([...home.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const broken = [...home.matchAll(/\shref="#([^"]+)"/g)].map((m) => m[1]).filter((id) => !ids.has(id));
  assert.deepEqual(broken, []);
});

// Fails when a download link (the hero, the closing section, the phone note, "Download again" or the
// Docs) names a file a release doesn't upload under its stable name: the download would 404.
test("every download link names one of the two files each release uploads", () => {
  const stable = new Set(["MesoVibe-Setup.exe", "MesoVibe.dmg"]);
  const links = PAGES.flatMap((page) =>
    [...read(page).matchAll(/https:\/\/github\.com\/danielfang7\/MesoVibe\/releases\/([^"]+)"/g)].map((m) => `${page}: ${m[1]}`)
  );
  assert.ok(links.length >= 8, `expected the download links on both pages, found ${links.length}`);
  const wrong = links.filter((link) => {
    const path = link.split(": ")[1];
    return !(path.startsWith("latest/download/") && stable.has(path.slice("latest/download/".length)));
  });
  assert.deepEqual(wrong, []);
});

// Fails when a Donate amount holds a test-mode link, where no real payment goes through, or the
// same link as another amount, which would charge the wrong amount.
test("each Donate amount opens its own live Stripe payment link", () => {
  const links = [...read("donate/index.html").matchAll(/\sdata-donate="[^"]*"\s+href="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(links.length > 0, "the Donate page has its buttons");
  for (const link of links) assert.match(link, /^https:\/\/buy\.stripe\.com\/(?!test_)[A-Za-z0-9]+$/);
  assert.equal(new Set(links).size, links.length, "each amount has its own link");
});

/** A WebP file's pixel size, read from its header (lossy VP8, lossless VP8L or extended VP8X). */
function webpSize(file) {
  const b = readFileSync(file);
  const kind = b.toString("ascii", 12, 16);
  if (kind === "VP8X") return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
  if (kind === "VP8L") {
    const bits = b.readUInt32LE(21);
    return [1 + (bits & 0x3fff), 1 + ((bits >> 14) & 0x3fff)];
  }
  if (kind === "VP8 ") return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
  throw new Error(`${file} is not a WebP file`);
}

// Fails when a picture of MesoVibe's own screens has no Dark-look twin, or the twin's size differs:
// a visitor with a dark system setting would get a missing picture or one that jumps in size.
// Rerun `node scripts/site-pictures.mjs` to remake both.
test("every app picture has a Dark-look twin of the same size", () => {
  const html = read("index.html");
  const dark = new Set();
  for (const [, list] of html.matchAll(/<source [^>]*srcset="([^"]+)"[^>]*media="\(prefers-color-scheme: dark\)"/g)) {
    for (const candidate of list.split(",")) dark.add(candidate.trim().split(/\s+/)[0]);
  }
  for (const [, list] of html.matchAll(/<source [^>]*media="\(prefers-color-scheme: dark\)"[^>]*srcset="([^"]+)"/g)) {
    for (const candidate of list.split(",")) dark.add(candidate.trim().split(/\s+/)[0]);
  }
  assert.ok(dark.size >= 6, `expected the app pictures' dark twins, found ${dark.size}`);
  for (const twin of dark) {
    assert.match(twin, /-dark\.webp$/, twin);
    const light = twin.replace(/-dark\.webp$/, ".webp");
    assert.ok(existsSync(join(WEB, twin)), `missing ${twin}`);
    assert.ok(existsSync(join(WEB, light)), `missing ${light}`);
    assert.deepEqual(webpSize(join(WEB, twin)), webpSize(join(WEB, light)), `${twin} and ${light} differ in size`);
  }
});

// Fails when the hero clip's still is a different size from the clip (the page would jump when it
// starts playing), when the clip could make sound or open full screen on a phone, or when a clip file
// grows past what a phone should download for an 8-second loop.
test("the hero clip is silent, waits to load, matches its still and stays small", () => {
  const html = read("index.html");
  const video = html.match(/<video\s[^>]*>/)?.[0];
  assert.ok(video, "the hero has a clip");
  for (const flag of ["muted", "loop", "playsinline"]) assert.match(video, new RegExp(`\\s${flag}[\\s>]`), flag);
  assert.match(video, /\spreload="none"/, "loads only once it's on screen");
  const attr = (name) => video.match(new RegExp(`\\s${name}="([^"]+)"`))?.[1];
  assert.deepEqual(webpSize(join(WEB, attr("poster"))), [Number(attr("width")), Number(attr("height"))], "the still is the clip's size");
  const clip = html.slice(html.indexOf(video), html.indexOf("</video>"));
  const files = [...clip.matchAll(/<source src="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(files.map((file) => file.split(".").pop()), ["webm", "mp4"], "WebM first, MP4 for the rest");
  for (const file of files) {
    const size = readFileSync(join(WEB, file)).length;
    assert.ok(size < 600_000, `${file} is ${size} bytes`);
  }
});

// Fails when the FAQ's structured data stops matching the visible questions and answers, so search
// and AI answer tools would quote an old answer. Run `node scripts/faq-markup.mjs` after a FAQ edit.
test("the FAQ's structured data matches the visible FAQ", async () => {
  const { faqFromHtml, faqJsonLd, writtenJsonLd } = await import("./faq-markup.mjs");
  const html = read("index.html");
  assert.ok(faqFromHtml(html).length >= 10, "the FAQ's questions are found");
  assert.deepEqual(writtenJsonLd(html), faqJsonLd(html));
});

/** The `--name: #rrggbb` colors in the first block that opens with `selector {` in a stylesheet. */
function colors(css, selector) {
  const start = css.indexOf(`${selector} {`);
  assert.notEqual(start, -1, `no ${selector} block`);
  const block = css.slice(start, css.indexOf("\n}", start));
  return Object.fromEntries([...block.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})\s*;/gi)].map(([, name, hex]) => [name, hex.toLowerCase()]));
}

// Fails when an app color changes and the website's copy of it doesn't: the site's buttons, EXP and
// mesos colors, its paper and green bands and its dark grounds would stop matching the app pictures
// shown on it.
test("the website's copies of app colors match the app", () => {
  const app = readFileSync(join(REPO, "ui", "src", "style.css"), "utf8");
  const appLight = colors(app, ":root");
  const appDark = { ...appLight, ...colors(app, ':root[data-look="dark"]') };
  const site = read("style.css");
  const siteLight = colors(site, ":root");
  const darkStart = site.indexOf("@media (prefers-color-scheme: dark)");
  const siteDark = colors(site.slice(darkStart), "  :root");
  const copies = [
    // [website color, app color] in the light page and the app's Light look
    [siteLight, appLight, [["page", "surface"], ["band", "surface-raised"], ["text", "text"], ["text-muted", "text-muted"], ["line", "line"], ["action", "accent"], ["action-hover", "accent-hover"], ["action-edge", "accent-edge"], ["on-action", "on-accent"], ["exp", "exp"], ["meso", "meso"], ["pace-rule", "pace-rule"]]],
    // the forest bands and the mini-HUD's card
    [siteLight, appLight, [["ink-ground", "hud-surface"], ["ink-line", "hud-rule"]]],
    // the graphite page under a dark system setting and the app's Dark look
    [siteDark, appDark, [["page", "surface"], ["band", "surface-raised"], ["text", "text"], ["text-muted", "text-muted"], ["line", "line"], ["action", "accent"], ["action-hover", "accent-hover"], ["action-edge", "accent-edge"], ["on-action", "on-accent"], ["exp", "exp"], ["meso", "meso"]]],
    // the ink bands' action color is the app's Dark-look accent
    [siteLight, appDark, [["ink-action", "accent"], ["ink-action-hover", "accent-hover"], ["ink-action-edge", "accent-edge"], ["on-ink-action", "on-accent"]]],
  ];
  const differ = [];
  for (const [siteColors, appColors, pairs] of copies) {
    for (const [mine, theirs] of pairs) {
      if (siteColors[mine] !== appColors[theirs]) differ.push(`--${mine} ${siteColors[mine]} vs app --${theirs} ${appColors[theirs]}`);
    }
  }
  assert.deepEqual(differ, []);
});
