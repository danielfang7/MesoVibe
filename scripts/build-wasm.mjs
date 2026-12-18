#!/usr/bin/env node
// Builds the engine for the browser: the mesovibe-wasm crate to WebAssembly, then its JavaScript
// side with the wasm-bindgen command, into wasm/pkg/ (not committed).
//
// The wasm-bindgen command must be exactly the version of the wasm-bindgen crate in Cargo.lock: a
// different one writes JavaScript that doesn't match the module, and fails only when the page
// runs. This checks first and says how to install the right one.
//
// Usage: node scripts/build-wasm.mjs [--demo | --print-bindgen]
//   --demo           also build the synthetic game windows the test page's demo and the Node test
//                    use. Never for a build players get.
//   --print-bindgen  print the wasm-bindgen version Cargo.lock wants, for installing it.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const demo = process.argv.includes("--demo");

/** The wasm-bindgen crate's version in Cargo.lock. */
export function lockedBindgen(lock) {
  // \r? for a Windows checkout, where Git may turn Cargo.lock's line endings into CRLF.
  const found = lock.match(/\[\[package\]\]\r?\nname = "wasm-bindgen"\r?\nversion = "([^"]+)"/);
  if (!found) throw new Error("Cargo.lock has no wasm-bindgen package");
  return found[1];
}

function run(command, args) {
  execFileSync(command, args, { cwd: root, stdio: "inherit" });
}

function main() {
  const wanted = lockedBindgen(readFileSync(join(root, "Cargo.lock"), "utf8"));
  if (process.argv.includes("--print-bindgen")) {
    console.log(wanted);
    return;
  }
  let installed = "";
  try {
    installed = execFileSync("wasm-bindgen", ["--version"], { encoding: "utf8" }).trim();
  } catch {
    installed = "not installed";
  }
  if (installed !== `wasm-bindgen ${wanted}`) {
    console.error(
      `wasm-bindgen ${wanted} is needed (found: ${installed}). Install it with:\n` +
        `  cargo install wasm-bindgen-cli --version ${wanted} --locked`,
    );
    process.exit(1);
  }
  const features = demo ? ["--features", "demo"] : [];
  run("cargo", [
    "build",
    "-p",
    "mesovibe-wasm",
    "--release",
    "--locked",
    "--target",
    "wasm32-unknown-unknown",
    ...features,
  ]);
  // Cargo's own idea of the target folder, which CARGO_TARGET_DIR or a config may move: a fixed
  // ./target could hand wasm-bindgen an old module.
  const metadata = JSON.parse(
    execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 }),
  );
  run("wasm-bindgen", [
    "--target",
    "web",
    "--out-dir",
    join("wasm", "pkg"),
    join(metadata.target_directory, "wasm32-unknown-unknown", "release", "mesovibe_wasm.wasm"),
  ]);
  // The JavaScript side is an ES module; say so, for Node.
  writeFileSync(join(root, "wasm", "pkg", "package.json"), '{ "type": "module" }\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
