#!/usr/bin/env node
// Packs the browser version for a release: the page built by `pnpm --filter @mesovibe/ui build:web`
// (ui/dist-web), with web.html as index.html so the website serves it at /web/, into
// mesovibe-web-<version>.tar.gz. CI packs it on every push to main; a release attaches it
// (scripts/release-manifest.mjs) and the website unpacks the copy its web/browser.json names
// (web/scripts/fetch-browser.mjs).
//
// The tar is written here, not by a tar program: plain files under short names, in name order,
// with no owners or times, so the same build always packs to the same bytes and the website's
// reader only has to read this one simple format.
//
// Usage: node scripts/pack-web.mjs [<built folder> [<out folder>]]

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const REPO = fileURLToPath(new URL("../", import.meta.url));

/** Where the website serves the page, as the page was built for (ui/vite.config.ts). */
export const WEB_PATH = "/web/";

/** The release file's name for `version`. */
export function webBundleName(version) {
  return `mesovibe-web-${version}.tar.gz`;
}

/** The longest name a plain tar header holds. */
const NAME_MAX = 100;

/** A tar header field: `value` as octal, zero-padded to `width - 1` digits and a NUL. */
function octal(value, width) {
  return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

/** One 512-byte tar header for a plain file. */
function header(name, size) {
  const block = Buffer.alloc(512);
  block.write(name, 0, "utf8");
  block.write(octal(0o644, 8), 100);
  block.write(octal(0, 8), 108);
  block.write(octal(0, 8), 116);
  block.write(octal(size, 12), 124);
  block.write(octal(0, 12), 136);
  block.fill(" ", 148, 156);
  block.write("0", 156);
  block.write("ustar\0", 257);
  block.write("00", 263);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return block;
}

/** A tar of `files` (name and bytes), names sorted, ending in the two empty blocks tar expects. */
export function tar(files) {
  const parts = [];
  for (const { name, bytes } of [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (Buffer.byteLength(name) > NAME_MAX || name.startsWith("/") || name.split("/").includes("..")) {
      throw new Error(`Can't pack ${name}: names are relative and at most ${NAME_MAX} bytes.`);
    }
    parts.push(header(name, bytes.length), bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

/** Every file under `folder`, by its name relative to it with forward slashes. */
function filesIn(folder) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else found.push({ name: relative(folder, path).split(sep).join("/"), bytes: readFileSync(path) });
    }
  };
  walk(folder);
  return found;
}

/**
 * The files to pack from a built folder: web.html becomes index.html. Throws if the page isn't
 * there, or was built for another address than the website's.
 */
export function bundleFiles(files) {
  const page = files.find((file) => file.name === "web.html");
  if (page === undefined) throw new Error("No web.html: build the page first (pnpm --filter @mesovibe/ui build:web).");
  if (!page.bytes.toString("utf8").includes(`src="${WEB_PATH}assets/`)) {
    throw new Error(`web.html wasn't built to be served at ${WEB_PATH}. Build it without MESOVIBE_WEB_BASE.`);
  }
  return files.map((file) => (file === page ? { name: "index.html", bytes: file.bytes } : file));
}

/** The workspace version in Cargo.toml, which the app and the page share. */
function version() {
  const cargo = readFileSync(join(REPO, "Cargo.toml"), "utf8");
  const found = /^\[workspace\.package\][^[]*?^version = "([^"]+)"/m.exec(cargo);
  if (found === null) throw new Error("No version in Cargo.toml's [workspace.package].");
  return found[1];
}

function main() {
  const built = process.argv[2] ?? join(REPO, "ui/dist-web");
  const out = process.argv[3] ?? join(REPO, "target/web");
  const bytes = gzipSync(tar(bundleFiles(filesIn(built))), { level: 9 });
  mkdirSync(out, { recursive: true });
  const path = join(out, webBundleName(version()));
  writeFileSync(path, bytes);
  console.log(path);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
