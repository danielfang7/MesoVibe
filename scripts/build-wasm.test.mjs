// The browser build installs and checks the wasm-bindgen command at the version Cargo.lock holds
// (scripts/build-wasm.mjs). Fails if that version isn't read, as on a Windows checkout whose
// Cargo.lock has CRLF line endings, where the build would stop before it starts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { lockedBindgen } from "./build-wasm.mjs";

test("reads the wasm-bindgen version from Cargo.lock, with either line ending", () => {
  const lock = '[[package]]\nname = "wasm-bindgen"\nversion = "0.2.130"\n';
  assert.equal(lockedBindgen(lock), "0.2.130");
  assert.equal(lockedBindgen(lock.replaceAll("\n", "\r\n")), "0.2.130");
  assert.match(lockedBindgen(readFileSync(new URL("../Cargo.lock", import.meta.url), "utf8")), /^\d+\.\d+\.\d+$/);
  assert.throws(() => lockedBindgen('[[package]]\nname = "wasm-bindgen-shared"\nversion = "0.2.130"\n'));
});
