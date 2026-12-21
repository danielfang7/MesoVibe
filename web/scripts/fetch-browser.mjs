#!/usr/bin/env node
// The website's build step (vercel.json's buildCommand): puts the browser version at /web/. It
// downloads mesovibe-web-<version>.tar.gz from the GitHub release that web/browser.json names,
// refuses it unless its SHA-256 is the one written there, and unpacks it into web/web/. With no
// version named there's no page yet, and nothing to do.
//
// When GitHub can't be reached, or the file isn't the one named, the build fails and the deploy
// before it stays live. Nothing built is committed: the release is the one copy of the page.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

const SITE = fileURLToPath(new URL("../", import.meta.url));

/** Where the page goes: web/web/, which the site serves at /web/. */
export const PAGE_FOLDER = join(SITE, "web");

/** The release file holding the browser version `version`. */
export function bundleUrl(version) {
  return `https://github.com/danielfang7/MesoVibe/releases/download/v${version}/mesovibe-web-${version}.tar.gz`;
}

/**
 * The version and SHA-256 that web/browser.json names, or null for no page yet. Throws on anything
 * else, so a typo fails the build rather than taking the page down.
 */
export function readPin(text) {
  const pin = JSON.parse(text);
  if (pin?.version === null && pin?.sha256 === null) return null;
  if (typeof pin?.version !== "string" || !/^\d+\.\d+\.\d+$/.test(pin.version)) {
    throw new Error(`browser.json's version isn't a release version like "0.14.0": ${JSON.stringify(pin?.version)}`);
  }
  if (typeof pin.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(pin.sha256)) {
    throw new Error("browser.json's sha256 isn't 64 lowercase hex digits (the release's SHA256SUMS has it).");
  }
  return { version: pin.version, sha256: pin.sha256 };
}

/** A tar header field as text, up to its first NUL. */
function field(block, start, length) {
  const raw = block.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? length : end).toString("utf8");
}

/**
 * The plain files in a tar, as scripts/pack-web.mjs writes it. Folders are skipped; links and other
 * kinds, and names that would leave the page's folder, are refused.
 */
export function untar(bytes) {
  const files = [];
  let at = 0;
  while (at + 512 <= bytes.length) {
    const block = bytes.subarray(at, at + 512);
    if (block.every((byte) => byte === 0)) break;
    const prefix = field(block, 345, 155);
    const name = prefix === "" ? field(block, 0, 100) : `${prefix}/${field(block, 0, 100)}`;
    const size = Number.parseInt(field(block, 124, 12).trim() || "0", 8);
    const kind = String.fromCharCode(block[156]);
    if (!Number.isSafeInteger(size) || at + 512 + size > bytes.length) throw new Error(`The bundle is cut short at ${name}.`);
    if (name === "" || name.startsWith("/") || name.includes("\\") || name.split("/").includes("..")) {
      throw new Error(`The bundle has a file outside its folder: ${name}`);
    }
    if (kind === "0" || kind === "\0") files.push({ name, bytes: bytes.subarray(at + 512, at + 512 + size) });
    else if (kind !== "5") throw new Error(`The bundle has something other than files and folders: ${name}`);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** The page's files from the downloaded bundle, once it's the one `pin` names. */
export function pageFiles(bytes, pin) {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== pin.sha256) {
    throw new Error(`mesovibe-web-${pin.version}.tar.gz has SHA-256 ${sha256}, not the ${pin.sha256} browser.json names.`);
  }
  const files = untar(gunzipSync(bytes));
  if (!files.some((file) => file.name === "index.html")) throw new Error("The bundle has no index.html.");
  return files;
}

/** Puts `files` in `folder`, replacing what was there. */
export function unpack(files, folder) {
  rmSync(folder, { recursive: true, force: true });
  for (const { name, bytes } of files) {
    const path = join(folder, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
}

async function main() {
  const pin = readPin(readFileSync(join(SITE, "browser.json"), "utf8"));
  if (pin === null) {
    console.log("browser.json names no version: the site has no browser version yet.");
    return;
  }
  const url = bundleUrl(pin.version);
  const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Couldn't download ${url}: HTTP ${response.status}.`);
  const files = pageFiles(Buffer.from(await response.arrayBuffer()), pin);
  unpack(files, PAGE_FOLDER);
  console.log(`The browser version ${pin.version}: ${files.length} files at /web/.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
