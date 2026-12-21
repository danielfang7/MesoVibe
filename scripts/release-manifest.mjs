#!/usr/bin/env node
// Puts a release together for in-app updates (docs/RELEASING.md): latest.json, which every
// installed MesoVibe reads to find a new version, and the files it points at, under the stable
// names the website links. Nothing is uploaded until every signature checks out against the public
// key in app/tauri.conf.json, so a release can't ship a manifest installed copies would reject.
//
//   node scripts/release-manifest.mjs --version 0.2.0 --notes notes.md \
//     --mac target/release/bundle/macos/MesoVibe.app.tar.gz \
//     --dmg target/release/bundle/dmg/MesoVibe_0.2.0_aarch64.dmg \
//     (--windows-from-ci | --windows MesoVibe_0.2.0_x64-setup.exe) \
//     (--web-from-ci | --web mesovibe-web-0.2.0.tar.gz | --no-web) [--out <folder>] [--publish]
//
// The Mac update package comes with its .sig from the release build. The Windows installer is
// either the one CI built when this commit landed on main (--windows-from-ci, downloaded with
// `gh`), or one built on a PC (--windows). Either way it's signed here with the update key, so the
// key never leaves this Mac. The browser version comes the same ways: the copy CI packed from this
// commit (--web-from-ci), or one packed here (--web, from scripts/pack-web.mjs). It's attached
// under its versioned name and listed in SHA256SUMS, and the website shows it once its
// web/browser.json names that version and SHA-256, which this prints. --publish drafts the GitHub
// release with `gh`; it becomes visible to installed copies only once it's published and marked
// Latest, after the draft's files are tested on both OSes.

import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

import { untar } from "../web/scripts/fetch-browser.mjs";
import { WEB_PATH, webBundleName } from "./pack-web.mjs";

const REPO = fileURLToPath(new URL("../", import.meta.url));

/** The names a release uploads, which the website's download links and latest.json point at. */
export const ASSETS = {
  mac: "MesoVibe.app.tar.gz",
  dmg: "MesoVibe.dmg",
  windows: "MesoVibe-Setup.exe",
  manifest: "latest.json",
  checksums: "SHA256SUMS",
};

/** The CI workflow that builds the Windows installer on every push to main, and its artifact. */
export const WINDOWS_CI = { workflow: "app-windows.yml", artifact: "mesovibe-windows-installer" };

/** The CI workflow that packs the browser version on every push to main, and its artifact. */
export const WEB_CI = { workflow: "ci.yml", artifact: "mesovibe-web" };

/** The Windows installer's name as `pnpm tauri build --bundles nsis` writes it. */
export function windowsInstallerName(version) {
  return `MesoVibe_${version}_x64-setup.exe`;
}

/** The updater targets (tauri-plugin-updater: `<os>-<arch>`). */
const TARGETS = { mac: "darwin-aarch64", windows: "windows-x86_64" };

/** Ed25519 public keys as DER: this fixed prefix, then the 32-byte key. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** The lines of a minisign file that Tauri stores base64-encoded (public keys, .sig files). */
function minisignLines(base64Text, what) {
  const text = Buffer.from(base64Text.trim(), "base64").toString("utf8");
  const lines = text.split("\n").map((line) => line.trim());
  if (!lines[0]?.startsWith("untrusted comment:")) throw new Error(`${what} isn't a minisign file.`);
  return lines;
}

/** The algorithm, key id and key of a Tauri updater public key (the `pubkey` in tauri.conf.json). */
export function parsePublicKey(pubkey) {
  if (typeof pubkey !== "string" || pubkey.trim() === "") {
    throw new Error("app/tauri.conf.json has no updater public key (plugins.updater.pubkey). See docs/RELEASING.md.");
  }
  const raw = Buffer.from(minisignLines(pubkey, "The updater public key")[1] ?? "", "base64");
  if (raw.length !== 42 || raw.toString("latin1", 0, 2) !== "Ed") throw new Error("The updater public key isn't an Ed25519 minisign key.");
  return {
    keyId: raw.subarray(2, 10),
    key: createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw.subarray(10)]), format: "der", type: "spki" }),
  };
}

/**
 * Throws unless `signature` (a .sig file's contents) signs `bytes` with `pubkey`, the way the
 * updater checks it (minisign: the file signature, then the global one over the trusted comment).
 */
export function verifySignature(bytes, signature, pubkey, what) {
  const { keyId, key } = parsePublicKey(pubkey);
  const lines = minisignLines(signature, `${what}'s signature`);
  const raw = Buffer.from(lines[1] ?? "", "base64");
  const trusted = lines[2] ?? "";
  const global = Buffer.from(lines[3] ?? "", "base64");
  if (raw.length !== 74 || !trusted.startsWith("trusted comment: ") || global.length !== 64) {
    throw new Error(`${what}'s signature is malformed.`);
  }
  if (!raw.subarray(2, 10).equals(keyId)) {
    throw new Error(`${what} was signed with another key than the one in app/tauri.conf.json.`);
  }
  const algorithm = raw.toString("latin1", 0, 2);
  // "ED": the file's BLAKE2b-512 hash is signed (what Tauri's signer makes); "Ed": the file itself.
  const message = algorithm === "ED" ? createHash("blake2b512").update(bytes).digest() : bytes;
  const sig = raw.subarray(10);
  if (!verify(null, message, key, sig)) throw new Error(`${what}'s signature doesn't match the file.`);
  const comment = Buffer.from(trusted.slice("trusted comment: ".length), "utf8");
  if (!verify(null, Buffer.concat([sig, comment]), key, global)) {
    throw new Error(`${what}'s signature has a tampered trusted comment.`);
  }
}

/** Where a release's files live, from the updater endpoint (one place names the repository). */
export function releaseBase(endpoint, version) {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/latest\/download\/latest\.json$/.exec(endpoint ?? "");
  if (match === null) throw new Error(`The updater endpoint isn't a GitHub latest-release latest.json: ${endpoint}`);
  return `https://github.com/${match[1]}/${match[2]}/releases/download/v${version}/`;
}

/** The asset names a web page links under releases/latest/download/. */
export function linkedAssets(html) {
  return [...html.matchAll(/releases\/latest\/download\/([^"'?#\s<>]+)/g)].map((match) => match[1]);
}

/** latest.json for `version`, with each platform's URL and signature. */
export function buildManifest({ version, notes, pubDate, base, signatures }) {
  return {
    version,
    notes,
    pub_date: pubDate,
    platforms: {
      [TARGETS.mac]: { signature: signatures.mac, url: `${base}${ASSETS.mac}` },
      [TARGETS.windows]: { signature: signatures.windows, url: `${base}${ASSETS.windows}` },
    },
  };
}

/** The workspace version in Cargo.toml: the app's one version (tauri.conf.json has none). */
export function cargoVersion(cargoToml) {
  const workspace = cargoToml.split(/^\[workspace\.package\]$/m)[1] ?? "";
  const match = /^version\s*=\s*"([^"]+)"/m.exec(workspace);
  if (match === null) throw new Error("Cargo.toml has no [workspace.package] version.");
  return match[1];
}

/**
 * Throws unless `bytes` is the browser version packed for the website: a gzipped tar with the page
 * as index.html, built to be served at /web/.
 */
export function checkWebBundle(bytes) {
  let files;
  try {
    files = untar(gunzipSync(bytes));
  } catch (error) {
    throw new Error(`The browser version isn't a bundle scripts/pack-web.mjs packed: ${error instanceof Error ? error.message : error}`);
  }
  const page = files.find((file) => file.name === "index.html");
  if (page === undefined) throw new Error("The browser version's bundle has no index.html.");
  if (!page.bytes.toString("utf8").includes(`src="${WEB_PATH}assets/`)) throw new Error(`The browser version wasn't built to be served at ${WEB_PATH}.`);
}

/**
 * Checks and stages a release in `out`: the update packages and installers under their stable
 * names, latest.json and SHA256SUMS. Returns the staged file paths. Throws, staging nothing
 * useful, on any mismatch.
 */
export function stageRelease({ version, notes, files, signatures, config, cargoToml, webHtml, out, now = new Date() }) {
  const expected = cargoVersion(cargoToml);
  if (version !== expected) throw new Error(`--version ${version} isn't the app's version in Cargo.toml (${expected}).`);
  const updater = config?.plugins?.updater ?? {};
  const base = releaseBase(updater.endpoints?.[0], version);
  const staged = { mac: ASSETS.mac, dmg: ASSETS.dmg, windows: ASSETS.windows };
  if (files.web) {
    checkWebBundle(readFileSync(files.web));
    staged.web = webBundleName(version);
  }
  const missing = linkedAssets(webHtml).filter((name) => !Object.values(ASSETS).includes(name));
  if (missing.length > 0) throw new Error(`web/index.html links release files this release doesn't upload: ${missing.join(", ")}`);
  for (const which of ["mac", "windows"]) {
    if (signatures[which] === undefined) throw new Error(`No signature for the ${which} update.`);
    verifySignature(readFileSync(files[which]), signatures[which], updater.pubkey, basename(files[which]));
  }
  mkdirSync(out, { recursive: true });
  const paths = [];
  const sums = [];
  for (const [which, name] of Object.entries(staged)) {
    const path = join(out, name);
    copyFileSync(files[which], path);
    paths.push(path);
    sums.push(`${createHash("sha256").update(readFileSync(path)).digest("hex")}  ${name}`);
  }
  const manifest = buildManifest({ version, notes, pubDate: now.toISOString().replace(/\.\d{3}Z$/, "Z"), base, signatures });
  const manifestPath = join(out, ASSETS.manifest);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  sums.push(`${createHash("sha256").update(readFileSync(manifestPath)).digest("hex")}  ${ASSETS.manifest}`);
  const sumsPath = join(out, ASSETS.checksums);
  writeFileSync(sumsPath, `${sums.join("\n")}\n`);
  return [...paths, manifestPath, sumsPath];
}

/**
 * A .sig next to `file`; when it's missing, it's made with the update key on this Mac
 * (~/.mesovibe/updater.key, or $MESOVIBE_UPDATER_KEY). The signer asks for the key's password
 * unless TAURI_SIGNING_PRIVATE_KEY_PASSWORD is set; it never goes on a command line.
 */
function signatureFor(file, { sign }) {
  const sigPath = `${file}.sig`;
  if (!existsSync(sigPath)) {
    if (!sign) throw new Error(`${sigPath} is missing.`);
    const key = process.env.MESOVIBE_UPDATER_KEY ?? join(homedir(), ".mesovibe", "updater.key");
    if (!existsSync(key)) throw new Error(`${basename(file)} has no .sig, and there's no update key at ${key} to sign it.`);
    // The key goes by its path; a key left in the environment by the build would clash with it.
    const env = { ...process.env };
    delete env.TAURI_SIGNING_PRIVATE_KEY;
    delete env.TAURI_SIGNING_PRIVATE_KEY_PATH;
    const signed = spawnSync("pnpm", ["exec", "tauri", "signer", "sign", "-f", key, file], {
      cwd: REPO,
      env,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    if (signed.status !== 0) throw new Error(`Signing ${basename(file)} failed.`);
  }
  return readFileSync(sigPath, "utf8").trim();
}

/**
 * The `gh` arguments that draft release v<version>. GitHub makes the tag when the draft is
 * published, so the draft names `commit`, the one the release was built from; with no target the
 * tag would land on wherever main is by then.
 */
export function draftArgs({ version, notesFile, commit, files }) {
  return ["release", "create", `v${version}`, "--draft", "--target", commit, "--title", `MesoVibe ${version}`, "--notes-file", notesFile, ...files];
}

/** The commit being released: this checkout's HEAD, which must already be on GitHub's main. */
function releaseCommit() {
  const git = (...args) => spawnSync("git", args, { cwd: REPO, encoding: "utf8" });
  const head = git("rev-parse", "HEAD");
  if (head.status !== 0) throw new Error("Couldn't read the current commit.");
  const commit = head.stdout.trim();
  if (git("fetch", "--quiet", "origin", "main").status !== 0) throw new Error("Couldn't fetch origin/main to check the release commit.");
  if (git("merge-base", "--is-ancestor", commit, "origin/main").status !== 0) {
    throw new Error(`${commit.slice(0, 7)} isn't on origin/main. Release from a commit that's merged to main.`);
  }
  return commit;
}

/**
 * The CI run that built `what` for `commit` when it was pushed to main, from
 * `gh run list --json databaseId,event,headBranch,headSha,status,conclusion`. Throws, saying what
 * to do, when there's none, it's still going, or it didn't succeed; `build` names the run and
 * `instead` the way round it.
 */
function ciRunFor(runs, commit, { what, build, instead }) {
  const ours = runs.filter((run) => run.headSha === commit && run.event === "push" && run.headBranch === "main");
  const built = ours.find((run) => run.status === "completed" && run.conclusion === "success");
  if (built) return built.databaseId;
  const short = commit.slice(0, 7);
  const going = ours.find((run) => run.status !== "completed");
  if (going) throw new Error(`CI is still building ${what} for ${short}. Wait for it (gh run watch ${going.databaseId}), then run this again.`);
  if (ours.length > 0) throw new Error(`CI's ${build} for ${short} didn't succeed (${ours[0].conclusion}). Rerun it from the Actions tab, or ${instead}.`);
  throw new Error(`CI has no ${build} of ${short} on main. Release from a commit pushed to main, or ${instead}.`);
}

/** CI's run that built the Windows installer for `commit` on main (see ciRunFor). */
export function windowsRunFor(runs, commit) {
  return ciRunFor(runs, commit, { what: "the Windows installer", build: "Windows build", instead: "pass --windows with an installer built on the PC" });
}

/** CI's run that packed the browser version for `commit` on main (see ciRunFor). */
export function webRunFor(runs, commit) {
  return ciRunFor(runs, commit, { what: "the browser version", build: "browser version build", instead: "pass --web with a bundle packed by scripts/pack-web.mjs" });
}

/** Downloads `artifact` from CI's run `run` into a new folder and returns the folder. */
function download(gh, run, artifact, what) {
  const dir = mkdtempSync(join(tmpdir(), "mesovibe-ci-"));
  const got = gh("run", "download", String(run), "--name", artifact, "--dir", dir);
  if (got.status !== 0) throw new Error(`Couldn't download CI's ${what} from run ${run}: ${got.stderr.trim()}`);
  return dir;
}

/**
 * Downloads the Windows installer CI built for `commit` (the release commit, already on main) into
 * a new folder and returns its path. Its name must carry `version`, so an installer built before
 * the version bump can't ship. CI keeps it for 30 days.
 */
function windowsFromCi(commit, version) {
  const gh = (...args) => spawnSync("gh", args, { cwd: REPO, encoding: "utf8" });
  const list = gh("run", "list", "--workflow", WINDOWS_CI.workflow, "--commit", commit, "--json", "databaseId,event,headBranch,headSha,status,conclusion");
  if (list.status !== 0) throw new Error(`Couldn't list CI's runs: ${list.stderr.trim()}`);
  const run = windowsRunFor(JSON.parse(list.stdout), commit);
  const dir = download(gh, run, WINDOWS_CI.artifact, "Windows installer");
  const name = windowsInstallerName(version);
  const found = readdirSync(dir);
  if (!found.includes(name)) throw new Error(`CI's run ${run} has ${found.join(", ") || "no files"}, not ${name}.`);
  console.log(`Windows installer: ${name}, built by CI run ${run} from ${commit.slice(0, 7)}.`);
  return join(dir, name);
}

/**
 * Downloads the browser version CI packed for `commit` (already on main) and returns its path. Its
 * name must carry `version`, so a bundle packed before the version bump can't ship.
 */
function webFromCi(commit, version) {
  const gh = (...args) => spawnSync("gh", args, { cwd: REPO, encoding: "utf8" });
  const list = gh("run", "list", "--workflow", WEB_CI.workflow, "--commit", commit, "--json", "databaseId,event,headBranch,headSha,status,conclusion");
  if (list.status !== 0) throw new Error(`Couldn't list CI's runs: ${list.stderr.trim()}`);
  const run = webRunFor(JSON.parse(list.stdout), commit);
  const dir = download(gh, run, WEB_CI.artifact, "browser version");
  const name = webBundleName(version);
  const found = readdirSync(dir);
  if (!found.includes(name)) throw new Error(`CI's run ${run} has ${found.join(", ") || "no files"}, not ${name}.`);
  console.log(`Browser version: ${name}, packed by CI run ${run} from ${commit.slice(0, 7)}.`);
  return join(dir, name);
}

export function parseArgs(argv) {
  const args = { publish: false, windowsFromCi: false, webFromCi: false, noWeb: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--publish") args.publish = true;
    else if (flag === "--windows-from-ci") args.windowsFromCi = true;
    else if (flag === "--web-from-ci") args.webFromCi = true;
    else if (flag === "--no-web") args.noWeb = true;
    else if (["--version", "--notes", "--mac", "--dmg", "--windows", "--web", "--out"].includes(flag)) args[flag.slice(2)] = argv[(i += 1)];
    else throw new Error(`Unknown argument: ${flag}`);
  }
  for (const required of ["version", "notes", "mac", "dmg"]) {
    if (!args[required]) throw new Error(`--${required} is required. See the top of scripts/release-manifest.mjs.`);
  }
  if (Boolean(args.windows) === args.windowsFromCi) {
    throw new Error("Give the Windows installer one way: --windows-from-ci for CI's build of this commit, or --windows <file>.");
  }
  if ([Boolean(args.web), args.webFromCi, args.noWeb].filter(Boolean).length !== 1) {
    throw new Error("Give the browser version one way: --web-from-ci for CI's bundle of this commit, --web <file>, or --no-web for a release without it.");
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cargoToml = readFileSync(join(REPO, "Cargo.toml"), "utf8");
  if (args.version !== cargoVersion(cargoToml)) throw new Error(`--version ${args.version} isn't the app's version in Cargo.toml (${cargoVersion(cargoToml)}).`);
  // Checked first, so a commit that can't be released fails before the key's password is asked.
  const commit = args.publish || args.windowsFromCi || args.webFromCi ? releaseCommit() : null;
  const windows = args.windowsFromCi ? windowsFromCi(commit, args.version) : args.windows;
  const web = args.webFromCi ? webFromCi(commit, args.version) : (args.web ?? null);
  const files = { mac: args.mac, dmg: args.dmg, windows, web };
  const out = args.out ?? mkdtempSync(join(tmpdir(), `mesovibe-${args.version}-`));
  const staged = stageRelease({
    version: args.version,
    notes: readFileSync(args.notes, "utf8").trim(),
    files,
    signatures: { mac: signatureFor(files.mac, { sign: false }), windows: signatureFor(files.windows, { sign: true }) },
    config: JSON.parse(readFileSync(join(REPO, "app/tauri.conf.json"), "utf8")),
    cargoToml,
    webHtml: readFileSync(join(REPO, "web/index.html"), "utf8"),
    out,
  });
  console.log(`Every signature checks out. Staged in ${out}:`);
  for (const path of staged) console.log(`  ${basename(path)}`);
  if (web !== null) {
    const sha256 = createHash("sha256").update(readFileSync(join(out, webBundleName(args.version)))).digest("hex");
    console.log(`Once the release is published, the website's release PR sets web/browser.json to:\n  ${JSON.stringify({ version: args.version, sha256 })}`);
  } else console.log("No browser version in this release: the website keeps the one its web/browser.json names.");
  if (!args.publish) {
    console.log("Rerun with --publish to draft the GitHub release.");
    return;
  }
  const tag = `v${args.version}`;
  const created = spawnSync("gh", draftArgs({ version: args.version, notesFile: args.notes, commit, files: staged }), {
    cwd: REPO,
    stdio: "inherit",
  });
  if (created.status !== 0) throw new Error("gh release create failed.");
  console.log(`Drafted ${tag} at ${commit.slice(0, 7)}. Test its files on both OSes, then publish it and mark it Latest (docs/RELEASING.md).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
