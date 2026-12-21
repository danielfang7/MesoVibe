// The browser version's trip from CI to the website: packed into a release file
// (scripts/pack-web.mjs), then downloaded and unpacked by the website's build
// (web/scripts/fetch-browser.mjs) only when it's the file web/browser.json names.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import { PAGE_FOLDER, bundleUrl, pageFiles, readPin, unpack, untar } from "../web/scripts/fetch-browser.mjs";
import { bundleFiles, tar, webBundleName } from "./pack-web.mjs";

const page = (base = "/web/") => Buffer.from(`<!doctype html><script type="module" src="${base}assets/web-1.js"></script>`);
const built = () => [
  { name: "web.html", bytes: page() },
  { name: "assets/web-1.js", bytes: Buffer.from("console.log(1)") },
  { name: "plugins/session-tracker.js", bytes: Buffer.alloc(700, 7) },
];
const pinFor = (bytes, version = "0.14.0") => ({ version, sha256: createHash("sha256").update(bytes).digest("hex") });

// What CI packs is what the website unpacks, with the page as index.html, and the same build packs
// to the same bytes. Fails if a file is lost or changed on the way, or the page keeps its old name.
test("a packed build unpacks to the same files, with the page as index.html", () => {
  const files = bundleFiles(built());
  const packed = tar(files);
  assert.deepEqual(tar([...files].reverse()), packed, "the same bytes whatever order the files came in");
  const back = untar(packed);
  assert.deepEqual(
    back.map(({ name, bytes }) => [name, bytes.toString("hex")]),
    [...files].sort((a, b) => (a.name < b.name ? -1 : 1)).map(({ name, bytes }) => [name, bytes.toString("hex")]),
  );
  assert.ok(back.some((file) => file.name === "index.html") && !back.some((file) => file.name === "web.html"));
  assert.equal(webBundleName("0.14.0"), "mesovibe-web-0.14.0.tar.gz");
});

// A page built for another address would load nothing on the website. Fails if it's packed anyway,
// or a build with no page is.
test("only a page built for /web/ is packed", () => {
  assert.throws(() => bundleFiles(built().map((file) => (file.name === "web.html" ? { ...file, bytes: page("/MesoVibe/web/") } : file))), /served at \/web\//);
  assert.throws(() => bundleFiles(built().filter((file) => file.name !== "web.html")), /No web.html/);
  assert.throws(() => tar([{ name: "../escape.js", bytes: Buffer.from("x") }]), /relative/);
});

// The website names the release it shows. Fails if no version stops being "no page", or a typo is
// taken for a version.
test("browser.json names a version and its SHA-256, or none", () => {
  assert.equal(readPin('{ "version": null, "sha256": null }'), null);
  const sha256 = "a".repeat(64);
  assert.deepEqual(readPin(JSON.stringify({ version: "0.14.0", sha256 })), { version: "0.14.0", sha256 });
  assert.throws(() => readPin(JSON.stringify({ version: "v0.14.0", sha256 })), /version/);
  assert.throws(() => readPin(JSON.stringify({ version: "0.14.0", sha256: "abc" })), /sha256/);
  assert.throws(() => readPin(JSON.stringify({ version: "0.14.0", sha256: null })), /sha256/);
  assert.equal(bundleUrl("0.14.0"), "https://github.com/danielfang7/MesoVibe/releases/download/v0.14.0/mesovibe-web-0.14.0.tar.gz");
  // The website's own file must read, or its build fails.
  readPin(readFileSync(new URL("../web/browser.json", import.meta.url), "utf8"));
});

// The website puts a downloaded file live only when it's the one browser.json names. Fails if a
// changed file, or one without a page, is unpacked.
test("the website unpacks only the file browser.json names", () => {
  const bytes = gzipSync(tar(bundleFiles(built())));
  assert.equal(pageFiles(bytes, pinFor(bytes)).length, 3);
  const changed = Buffer.from(bytes);
  changed[changed.length - 20] ^= 1;
  assert.throws(() => pageFiles(changed, pinFor(bytes)), /SHA-256/);
  const noPage = gzipSync(tar([{ name: "assets/web-1.js", bytes: Buffer.from("x") }]));
  assert.throws(() => pageFiles(noPage, pinFor(noPage)), /no index.html/);
});

// A tar can hold links and names that climb out of its folder. Fails if the website's reader
// writes either.
test("links and names outside the page's folder are refused", () => {
  const entry = (name, kind) => {
    const packed = tar([{ name: "x", bytes: Buffer.from("x") }]);
    packed.write(name.padEnd(100, "\0"), 0, "latin1");
    packed.write(kind, 156, "latin1");
    return packed;
  };
  assert.throws(() => untar(entry("../outside", "0")), /outside its folder/);
  assert.throws(() => untar(entry("/etc/x", "0")), /outside its folder/);
  assert.throws(() => untar(entry("link", "2")), /other than files and folders/);
});

// Unpacking replaces the page that was there, so no file of an older version lingers. Fails if an
// old file survives.
test("unpacking replaces the page that was there", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mesovibe-web-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const folder = join(dir, "web");
  unpack([{ name: "assets/old.js", bytes: Buffer.from("old") }], folder);
  unpack(untar(tar(bundleFiles(built()))), folder);
  assert.equal(existsSync(join(folder, "assets/old.js")), false);
  assert.equal(readFileSync(join(folder, "index.html"), "utf8"), page().toString());
  assert.ok(PAGE_FOLDER.endsWith(join("web", "web")), "unpacked where the site serves /web/");
});
